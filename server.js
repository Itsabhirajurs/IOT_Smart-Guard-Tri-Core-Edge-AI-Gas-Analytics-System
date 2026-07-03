/**
 * ============================================================
 * Smart Guard — Tri-Core Edge AI Command Server
 * ============================================================
 * Platform:  Node.js + Express + SQLite + Gemini AI
 * Features:  Persistent telemetry storage, 3-tier API rate
 *            limiting, customized AI alerts with real data,
 *            cached WhatsApp replies, premium dashboard.
 * ============================================================
 */

require('dotenv').config();
const express = require('express');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const db = require('./db');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
const PORT = 3000;

// --- CREDENTIALS ---
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const MY_PHONE_NUMBER = process.env.MY_PHONE_NUMBER;

// --- THRESHOLDS ---
const HARD_THRESHOLD = 1800;
const WARNING_THRESHOLD = 1500;

// --- RATE LIMITING CONSTANTS ---
const AI_LOOP_INTERVAL_MS = 60000;        // Run analysis loop every 60 seconds
const BASE_COOLDOWN_MS = 5 * 60 * 1000;   // 5 min cooldown between Gemini calls
const EXTENDED_COOLDOWN_MS = 10 * 60 * 1000; // 10 min if too many alerts recently
const MAX_ALERTS_PER_HOUR = 3;             // If more than 3 alerts/hour, extend cooldown
const CHANGE_THRESHOLD_PPM = 50;           // Minimum PPM change to justify a new Gemini call
const CACHE_FRESHNESS_MS = 2 * 60 * 1000;  // 2 min: serve cached reply for WhatsApp

// --- SYSTEM STATE (In-memory, fast access) ---
let systemState = {
  currentStatus: 'SAFE',
  lastAlertTime: 0,
  lastGeminiCallTime: 0,
  lastHighestValue: 0,
  serverStartTime: Date.now()
};

// --- GEMINI AI MODEL ---
const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

// --- STARTUP: Clean old data ---
const cleaned = db.cleanOldData(24, 7);
console.log(`[DB CLEANUP] Removed ${cleaned.readingsDeleted} old readings, ${cleaned.alertsDeleted} old alerts.`);

// ===================================================================
// HELPER: FETCH ML FORECAST FROM PYTHON
// ===================================================================
async function getPythonMlForecast(historyWindow) {
  try {
    const mlRes = await fetch('http://127.0.0.1:5000/predict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ history: historyWindow })
    });
    const mlData = await mlRes.json();
    return mlData.forecast;
  } catch (e) {
    return 'Python ML Engine is currently offline.';
  }
}

// ===================================================================
// HELPER: DISPATCH WHATSAPP + TERMINAL + DB LOG
// ===================================================================
function dispatchNotification(alertType, title, message, gasLevel, mlForecast = '') {
  const timestamp = new Date().toLocaleTimeString();

  // 1. ALWAYS print to terminal
  console.log(`\n=================================================`);
  console.log(`🚨 [${title.toUpperCase()}] @ ${timestamp}`);
  console.log(`${message}`);
  console.log(`=================================================\n`);

  // 2. ALWAYS log to SQLite
  db.insertAlert(alertType, message, gasLevel, mlForecast);

  // 3. Update the AI cache so WhatsApp can serve this immediately
  db.updateCachedSummary(message, systemState.currentStatus, mlForecast, gasLevel);

  // 4. Send WhatsApp (if Twilio is configured)
  if (!TWILIO_ACCOUNT_SID) return;

  const client = require('twilio')(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

  client.messages.create({
    from: 'whatsapp:+14155238886',
    body: `*[${title}]* - ${timestamp}\n\n${message}`,
    to: MY_PHONE_NUMBER
  })
    .then(msg => console.log(`[WHATSAPP] Delivered: ${msg.sid}`))
    .catch(err => {
      if (err.code === 20429 || err.status === 429) {
        console.error(`[TWILIO ERROR] Rate limit exceeded! Check terminal for data.`);
      } else {
        console.error(`[TWILIO LIMIT] Message blocked by Sandbox, analysis printed above.`);
      }
    });
}

// ===================================================================
// 1. INGESTION ENDPOINT — Stores every reading in SQLite
// ===================================================================
app.post('/api/telemetry', (req, res) => {
  const { rawGasLevel } = req.body;
  if (rawGasLevel === undefined) return res.status(400).send('Missing data');

  const currentLevel = parseInt(rawGasLevel);
  const timestamp = new Date().toLocaleTimeString();

  // Determine status for this reading
  let readingStatus = 'SAFE';
  if (currentLevel > HARD_THRESHOLD) readingStatus = 'CRITICAL';
  else if (currentLevel > WARNING_THRESHOLD) readingStatus = 'WARNING';

  // Store in SQLite (persistent, ordered, no data loss)
  db.insertReading(timestamp, currentLevel, readingStatus);

  // --- INSTANT HARDWARE FAILSAFE (Bypass AI — zero latency) ---
  if (currentLevel > HARD_THRESHOLD && systemState.currentStatus !== 'CRITICAL') {
    systemState.currentStatus = 'CRITICAL';
    systemState.lastAlertTime = Date.now();
    systemState.lastHighestValue = currentLevel;

    // Get quick stats for a rich message
    const stats = db.getStats(5);
    const message = `🔴 CRITICAL BREACH: Sensor reads ${currentLevel} PPM (Limit: ${HARD_THRESHOLD} PPM).\n` +
      `📊 Last 5 min stats: Min ${stats.min} | Max ${stats.max} | Avg ${stats.avg} PPM | Trend: ${stats.trend}\n` +
      `⚡ Exhaust fan relay engaged immediately.`;

    dispatchNotification('CRITICAL', 'Hardware Failsafe Triggered', message, currentLevel);
  }

  res.status(200).send('success');
});

// ===================================================================
// 2. THE "SMART GUARD" AI ANALYSIS LOOP — 3-Tier Rate Limiting
// ===================================================================
async function runAiAnalysis() {
  const totalReadings = db.getTotalReadings();
  if (totalReadings < 10) {
    console.log('[AI ENGINE] Insufficient data. Waiting for more readings...');
    return;
  }

  // Get data from SQLite
  const recentReadings = db.getRecentReadings(10);
  const historyWindow = recentReadings.map(d => d.gasLevel);
  const latestValue = historyWindow[historyWindow.length - 1];
  const stats5min = db.getStats(5);
  const stats30min = db.getStats(30);

  // ===========================================
  // GATE 1: DATA GATE — Skip if completely safe
  // ===========================================
  if (latestValue < WARNING_THRESHOLD && systemState.currentStatus === 'SAFE') {
    console.log(`[AI ENGINE] Data Gate: Safe (${latestValue} PPM). Skipping Gemini.`);
    return;
  }

  // ===========================================
  // GATE 2: COOLDOWN GATE — Protect API quotas
  // ===========================================
  const timeSinceLastGemini = Date.now() - systemState.lastGeminiCallTime;
  const alertsLastHour = db.getAlertCountSince(60);

  // Choose cooldown duration based on alert frequency
  const cooldownMs = alertsLastHour >= MAX_ALERTS_PER_HOUR ? EXTENDED_COOLDOWN_MS : BASE_COOLDOWN_MS;

  // BYPASS COOLDOWN: If we are in an emergency but recovering, we want to inform the user!
  let bypassCooldown = false;
  if (systemState.currentStatus !== 'SAFE') {
    if (latestValue < WARNING_THRESHOLD) {
      bypassCooldown = true; // Reached safe levels! Update immediately!
    } else if (systemState.lastHighestValue > 0 && (systemState.lastHighestValue - latestValue >= 50)) {
      bypassCooldown = true; // Dropping significantly, inform user of cooldown!
    }
  }

  if (!bypassCooldown && timeSinceLastGemini < cooldownMs) {
    const remainingSec = Math.round((cooldownMs - timeSinceLastGemini) / 1000);
    console.log(`[AI ENGINE] Cooldown Gate: ${remainingSec}s remaining. (${alertsLastHour} alerts this hour)`);
    return;
  }

  // ===========================================
  // GATE 3: CHANGE GATE — Skip if nothing changed
  // ===========================================
  const cachedSummary = db.getCachedSummary();
  if (cachedSummary && cachedSummary.last_avg_ppm > 0) {
    const ppmChange = Math.abs(stats5min.avg - cachedSummary.last_avg_ppm);
    if (ppmChange < CHANGE_THRESHOLD_PPM && systemState.currentStatus !== 'CRITICAL') {
      console.log(`[AI ENGINE] Change Gate: PPM shift only ${ppmChange.toFixed(1)} (need ${CHANGE_THRESHOLD_PPM}). Skipping.`);
      return;
    }
  }

  // ===== ALL GATES PASSED — CALL GEMINI =====
  console.log('[AI ENGINE] All gates passed. Waking Gemini for analysis...');
  systemState.lastGeminiCallTime = Date.now();

  // Fetch ML forecast from Python
  const pythonForecast = await getPythonMlForecast(historyWindow);

  // Get recent alerts for context (so Gemini doesn't repeat itself)
  const recentAlerts = db.getRecentAlerts(3);
  const alertHistory = recentAlerts.map(a => `[${a.alert_type}] ${a.message}`).join('\n');

  const systemPrompt = `
    You are an AI safety guard monitoring a real gas sensor. Your job is to generate a concise, actionable WhatsApp alert.
    
    CURRENT DATA FROM SQLITE DATABASE:
    - Latest Reading: ${latestValue} PPM
    - Last 10 readings: ${JSON.stringify(historyWindow)}
    - 5-Minute Stats: Min=${stats5min.min}, Max=${stats5min.max}, Avg=${stats5min.avg}, Trend=${stats5min.trend}, Count=${stats5min.count}
    - 30-Minute Stats: Min=${stats30min.min || 'N/A'}, Max=${stats30min.max || 'N/A'}, Avg=${stats30min.avg || 'N/A'}, Trend=${stats30min.trend || 'N/A'}
    
    MACHINE LEARNING PREDICTION (from Python Scikit-Learn):
    "${pythonForecast}"
    
    THRESHOLDS:
    - Hard Limit (Fan activates): ${HARD_THRESHOLD} PPM
    - Warning Band: ${WARNING_THRESHOLD} PPM
    
    SYSTEM MEMORY:
    - Previous Status: ${systemState.currentStatus}
    - Highest recorded value: ${systemState.lastHighestValue}
    
    RECENT ALERT HISTORY (what you already told the user):
    ${alertHistory || 'No recent alerts.'}

    INSTRUCTIONS:
    Return EXACTLY ONE valid JSON object. No markdown, no backticks, just the raw JSON:
    {"newStatus": "SAFE or WARNING", "action": "ALERT or SILENCE", "message": "Your message here"}

    RULES FOR ACTION:
    1. WARNING and Previous was SAFE -> "ALERT".
    2. WARNING and Previous was WARNING -> "ALERT" ONLY if value jumped 50+ PPM OR dropped 50+ PPM (cooling down). Otherwise "SILENCE".
    3. CRITICAL -> "ALERT" if value is rising, OR if it's dropping/cooling down so the user knows it's clearing.
    4. SAFE and Previous was WARNING or CRITICAL -> "ALERT" (Tell user the room is safe now with recovery data).
    5. SAFE and Previous was SAFE -> "SILENCE".

    RULES FOR MESSAGE (CRITICAL — FOLLOW THESE EXACTLY):
    - ALWAYS include the EXACT current PPM value (e.g., "Current: 1623 PPM")
    - ALWAYS explicitly state if levels are RISING or DECREASING/COOLING DOWN
    - ALWAYS include the ML prediction from Python
    - ALWAYS include the min/max range
    - Keep it under 200 words
    - Do NOT repeat what the recent alert history already said
    - You MAY use relevant emojis (e.g. 🔴, 🟢, 📉, 📈) to make the message clear and engaging.
    `;

  try {
    const result = await model.generateContent(systemPrompt);
    let responseText = result.response.text().trim();

    // Strip markdown backticks
    responseText = responseText.replace(/```json/gi, '').replace(/```/g, '').trim();

    const aiResponse = JSON.parse(responseText);

    if (aiResponse.action === 'ALERT') {
      dispatchNotification(
        aiResponse.newStatus === 'SAFE' ? 'SAFE_RECOVERY' : 'WARNING',
        'Guard AI Analysis',
        aiResponse.message,
        latestValue,
        pythonForecast
      );
      systemState.lastAlertTime = Date.now();
      systemState.lastHighestValue = Math.max(latestValue, systemState.lastHighestValue);
    } else {
      console.log(`[AI ENGINE] Gemini decided: SILENCE. Status: ${aiResponse.newStatus}`);
      // Still update the cache even on silence, so WhatsApp has fresh data
      db.updateCachedSummary(
        aiResponse.message || `System ${aiResponse.newStatus}. Latest: ${latestValue} PPM.`,
        aiResponse.newStatus,
        pythonForecast,
        stats5min.avg
      );
    }

    // Update system state
    if (aiResponse.newStatus === 'SAFE' && systemState.currentStatus !== 'SAFE') {
      systemState.lastHighestValue = 0; // Reset on recovery
    }
    systemState.currentStatus = aiResponse.newStatus;

  } catch (error) {
    if (error.status === 503 || error.status === 429) {
      console.log('[AI ENGINE] API busy/rate-limited. Will retry next cycle.');
    } else {
      console.error('[GEMINI ERROR] Failed to parse AI response:', error.message);
    }
  }
}
setInterval(runAiAnalysis, AI_LOOP_INTERVAL_MS);

// ===================================================================
// 3. HARDWARE MAINTENANCE CRON (Drift Detection via Python ML)
// ===================================================================
async function runDailyMaintenanceCheck() {
  const totalReadings = db.getTotalReadings();
  if (totalReadings < 50) return;

  const fullHistory = db.getRecentReadings(500).map(d => d.gasLevel);

  try {
    const pyRes = await fetch('http://127.0.0.1:5000/maintenance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ history: fullHistory })
    });

    const diagnostic = await pyRes.json();

    if (diagnostic.status === 'DEGRADED') {
      dispatchNotification(
        'MAINTENANCE',
        'Maintenance Required',
        `🤖 Diagnostics:\n${diagnostic.message}`,
        fullHistory[fullHistory.length - 1],
        diagnostic.message
      );
    }
  } catch (error) {
    // Python server might be offline, silently ignore
  }
}
setInterval(runDailyMaintenanceCheck, 120000);

// ===================================================================
// 4. TWO-WAY WHATSAPP WEBHOOK — Cache-First Strategy
// ===================================================================
app.post('/api/whatsapp/reply', async (req, res) => {
  const userMessage = req.body.Body;
  console.log(`\n[INCOMING WEBHOOK] User asked: "${userMessage}"`);

  // --- CACHE-FIRST: Check if we have a fresh cached summary ---
  const cached = db.getCachedSummary();
  const cacheAge = cached ? (Date.now() - new Date(cached.updated_at).getTime()) : Infinity;

  if (cached && cacheAge < CACHE_FRESHNESS_MS) {
    console.log('[WEBHOOK] Serving cached AI summary (no Gemini call needed).');

    const stats = db.getStats(5);
    const cachedReply = `📡 *Smart Guard Status Report*\n\n` +
      `Status: ${cached.last_status}\n` +
      `Latest: ${Math.round(cached.last_avg_ppm)} PPM\n` +
      `5-min Range: ${stats.min}-${stats.max} PPM | Trend: ${stats.trend}\n` +
      `ML Forecast: ${cached.last_forecast}\n\n` +
      `_Last analyzed ${Math.round(cacheAge / 1000)}s ago_`;

    dispatchNotification('WEBHOOK_REPLY', 'Status Reply (Cached)', cachedReply, stats.avg || 0);

    res.set('Content-Type', 'text/xml');
    return res.send('<Response></Response>');
  }

  // --- CACHE MISS: Call Gemini with full context ---
  console.log('[WEBHOOK] Cache stale. Calling Gemini with SQLite context...');

  const stats5min = db.getStats(5);
  const stats30min = db.getStats(30);
  const recentReadings = db.getRecentReadings(10).map(d => d.gasLevel);
  const recentAlerts = db.getRecentAlerts(3);
  const alertSummary = recentAlerts.map(a => `${a.alert_type}: ${a.message}`).join('\n');
  const pythonForecast = await getPythonMlForecast(recentReadings);

  const prompt = `
    You are the AI guard for this facility. The owner texted you: "${userMessage}"
    
    LIVE DATA FROM DATABASE:
    - Last 10 readings: ${JSON.stringify(recentReadings)} PPM
    - 5-Min Stats: Min=${stats5min.min}, Max=${stats5min.max}, Avg=${stats5min.avg}, Trend=${stats5min.trend}
    - 30-Min Stats: Min=${stats30min.min || 'N/A'}, Max=${stats30min.max || 'N/A'}, Avg=${stats30min.avg || 'N/A'}
    - System Status: ${systemState.currentStatus}
    - ML Forecast: ${pythonForecast}
    - Total readings stored: ${db.getTotalReadings()}
    
    RECENT ALERTS:
    ${alertSummary || 'No recent alerts.'}
    
    Reply directly to the owner. Include exact PPM values, the trend, and ML prediction. 
    Be concise, professional, and specific. No JSON — just plain text.
    `;

  try {
    const result = await model.generateContent(prompt);
    const replyText = result.response.text().trim();

    // Cache this response
    db.updateCachedSummary(replyText, systemState.currentStatus, pythonForecast, stats5min.avg || 0);

    dispatchNotification('WEBHOOK_REPLY', 'Direct Reply', replyText, stats5min.avg || 0, pythonForecast);

    res.set('Content-Type', 'text/xml');
    res.send('<Response></Response>');
  } catch (error) {
    console.error('[WEBHOOK ERROR]', error.message);
    res.status(500).send('Error');
  }
});

// ===================================================================
// 5. REST API ENDPOINTS
// ===================================================================

// Telemetry data (supports ?limit= and ?minutes= query params)
app.get('/api/telemetry', (req, res) => {
  const limit = parseInt(req.query.limit) || 200;
  const minutes = parseInt(req.query.minutes);

  if (minutes) {
    res.json(db.getReadingsSince(minutes));
  } else {
    res.json(db.getRecentReadings(limit));
  }
});

// Computed statistics
app.get('/api/stats', (req, res) => {
  const minutes = parseInt(req.query.minutes) || 5;
  res.json(db.getStats(minutes));
});

// Alert history
app.get('/api/alerts', (req, res) => {
  const limit = parseInt(req.query.limit) || 10;
  res.json(db.getRecentAlerts(limit));
});

// System status + cached AI summary
app.get('/api/status', (req, res) => {
  const cached = db.getCachedSummary();
  const stats = db.getStats(5);
  res.json({
    status: systemState.currentStatus,
    uptime: Math.round((Date.now() - systemState.serverStartTime) / 1000),
    totalReadings: db.getTotalReadings(),
    lastGeminiCall: systemState.lastGeminiCallTime
      ? `${Math.round((Date.now() - systemState.lastGeminiCallTime) / 1000)}s ago`
      : 'Never',
    alertsLastHour: db.getAlertCountSince(60),
    currentStats: stats,
    aiCache: cached
  });
});

// ===================================================================
// 6. PREMIUM DASHBOARD UI
// ===================================================================
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Smart Guard — Command Center</title>
  <meta name="description" content="Real-time gas monitoring dashboard with AI-powered predictive analytics">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      --bg-deep: #0a0e1a;
      --bg-card: rgba(17, 24, 45, 0.7);
      --bg-glass: rgba(255,255,255,0.04);
      --border-glass: rgba(255,255,255,0.08);
      --text-primary: #e8ecf4;
      --text-secondary: #7a8baa;
      --text-muted: #4a5568;
      --accent-safe: #10b981;
      --accent-safe-glow: rgba(16, 185, 129, 0.2);
      --accent-warning: #f59e0b;
      --accent-warning-glow: rgba(245, 158, 11, 0.2);
      --accent-critical: #ef4444;
      --accent-critical-glow: rgba(239, 68, 68, 0.25);
      --accent-blue: #3b82f6;
      --accent-purple: #8b5cf6;
      --radius: 16px;
      --radius-sm: 10px;
    }

    body {
      font-family: 'Inter', system-ui, sans-serif;
      background: var(--bg-deep);
      color: var(--text-primary);
      min-height: 100vh;
      overflow-x: hidden;
    }

    /* Animated gradient background */
    body::before {
      content: '';
      position: fixed; top: 0; left: 0; right: 0; bottom: 0;
      background: radial-gradient(ellipse at 20% 50%, rgba(59,130,246,0.08) 0%, transparent 50%),
                  radial-gradient(ellipse at 80% 20%, rgba(139,92,246,0.06) 0%, transparent 50%),
                  radial-gradient(ellipse at 50% 80%, rgba(16,185,129,0.05) 0%, transparent 50%);
      z-index: 0;
      pointer-events: none;
    }

    .container {
      max-width: 1200px; margin: 0 auto; padding: 30px 24px;
      position: relative; z-index: 1;
    }

    /* Header */
    .header {
      display: flex; align-items: center; justify-content: space-between;
      margin-bottom: 32px; flex-wrap: wrap; gap: 16px;
    }
    .header h1 {
      font-size: 1.8rem; font-weight: 800; letter-spacing: -0.5px;
      background: linear-gradient(135deg, #e8ecf4 0%, #7a8baa 100%);
      -webkit-background-clip: text; -webkit-text-fill-color: transparent;
    }
    .header-badge {
      display: flex; align-items: center; gap: 8px;
      background: var(--bg-glass); border: 1px solid var(--border-glass);
      padding: 8px 16px; border-radius: 100px; font-size: 0.8rem;
      color: var(--text-secondary);
    }
    .header-badge .dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--accent-safe); animation: pulse-dot 2s infinite;
    }
    @keyframes pulse-dot {
      0%, 100% { opacity: 1; box-shadow: 0 0 0 0 var(--accent-safe-glow); }
      50% { opacity: 0.7; box-shadow: 0 0 0 8px transparent; }
    }

    /* Status Banner */
    .status-banner {
      background: var(--bg-card);
      backdrop-filter: blur(20px);
      border: 1px solid var(--border-glass);
      border-radius: var(--radius);
      padding: 24px 28px;
      margin-bottom: 24px;
      display: flex; align-items: center; gap: 20px;
      transition: all 0.5s ease;
      position: relative;
      overflow: hidden;
    }
    .status-banner::before {
      content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 4px;
      border-radius: 4px 0 0 4px; transition: background 0.5s;
    }
    .status-banner.SAFE::before { background: var(--accent-safe); }
    .status-banner.WARNING::before { background: var(--accent-warning); }
    .status-banner.CRITICAL::before { background: var(--accent-critical); }
    .status-banner.SAFE { box-shadow: inset 0 0 60px var(--accent-safe-glow); }
    .status-banner.WARNING { box-shadow: inset 0 0 60px var(--accent-warning-glow); }
    .status-banner.CRITICAL { box-shadow: inset 0 0 60px var(--accent-critical-glow); animation: critical-pulse 1.5s infinite; }
    @keyframes critical-pulse {
      0%, 100% { box-shadow: inset 0 0 60px var(--accent-critical-glow); }
      50% { box-shadow: inset 0 0 100px rgba(239,68,68,0.35); }
    }
    .status-icon { font-size: 2.2rem; }
    .status-info { flex: 1; }
    .status-label { font-size: 0.75rem; font-weight: 600; text-transform: uppercase; letter-spacing: 1.5px; color: var(--text-secondary); margin-bottom: 4px; }
    .status-value { font-size: 1.5rem; font-weight: 700; }
    .status-ppm { font-size: 2rem; font-weight: 800; font-variant-numeric: tabular-nums; }

    /* Stat Cards Grid */
    .stats-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 16px; margin-bottom: 24px;
    }
    .stat-card {
      background: var(--bg-card); backdrop-filter: blur(20px);
      border: 1px solid var(--border-glass);
      border-radius: var(--radius-sm); padding: 20px;
      transition: transform 0.25s, box-shadow 0.25s;
    }
    .stat-card:hover {
      transform: translateY(-2px);
      box-shadow: 0 8px 32px rgba(0,0,0,0.3);
    }
    .stat-card .stat-label {
      font-size: 0.7rem; font-weight: 600; text-transform: uppercase;
      letter-spacing: 1.2px; color: var(--text-secondary); margin-bottom: 8px;
    }
    .stat-card .stat-value {
      font-size: 1.6rem; font-weight: 700;
      font-variant-numeric: tabular-nums;
    }
    .stat-card .stat-unit {
      font-size: 0.75rem; color: var(--text-secondary); font-weight: 400;
    }
    .stat-card.trend-rising .stat-value { color: var(--accent-critical); }
    .stat-card.trend-falling .stat-value { color: var(--accent-safe); }
    .stat-card.trend-stable .stat-value { color: var(--accent-blue); }

    /* Chart & Alert Cards */
    .card {
      background: var(--bg-card); backdrop-filter: blur(20px);
      border: 1px solid var(--border-glass);
      border-radius: var(--radius); padding: 24px; margin-bottom: 24px;
    }
    .card-header {
      display: flex; justify-content: space-between; align-items: center;
      margin-bottom: 16px;
    }
    .card-title {
      font-size: 0.95rem; font-weight: 600; color: var(--text-primary);
    }
    .card-subtitle {
      font-size: 0.75rem; color: var(--text-secondary);
    }

    /* Alert History */
    .alert-list { list-style: none; }
    .alert-item {
      display: flex; align-items: flex-start; gap: 12px;
      padding: 14px 0; border-bottom: 1px solid var(--border-glass);
      animation: fadeIn 0.3s ease;
    }
    .alert-item:last-child { border-bottom: none; }
    @keyframes fadeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    .alert-badge {
      font-size: 0.65rem; font-weight: 700; text-transform: uppercase;
      padding: 3px 8px; border-radius: 4px; white-space: nowrap; margin-top: 2px;
    }
    .alert-badge.CRITICAL { background: rgba(239,68,68,0.15); color: var(--accent-critical); }
    .alert-badge.WARNING { background: rgba(245,158,11,0.15); color: var(--accent-warning); }
    .alert-badge.SAFE_RECOVERY { background: rgba(16,185,129,0.15); color: var(--accent-safe); }
    .alert-badge.MAINTENANCE { background: rgba(139,92,246,0.15); color: var(--accent-purple); }
    .alert-badge.WEBHOOK_REPLY { background: rgba(59,130,246,0.15); color: var(--accent-blue); }
    .alert-msg { font-size: 0.85rem; color: var(--text-secondary); line-height: 1.5; flex: 1; }
    .alert-time { font-size: 0.7rem; color: var(--text-muted); white-space: nowrap; }

    /* AI Summary Box */
    .ai-summary {
      background: linear-gradient(135deg, rgba(59,130,246,0.08), rgba(139,92,246,0.06));
      border: 1px solid rgba(59,130,246,0.15);
      border-radius: var(--radius-sm); padding: 18px;
      font-size: 0.85rem; color: var(--text-secondary); line-height: 1.6;
      margin-top: 16px;
    }
    .ai-summary-label {
      font-size: 0.7rem; font-weight: 700; text-transform: uppercase;
      letter-spacing: 1px; color: var(--accent-blue); margin-bottom: 8px;
    }

    /* Footer */
    .footer {
      text-align: center; padding: 24px 0;
      font-size: 0.75rem; color: var(--text-muted);
    }

    /* Responsive */
    @media (max-width: 640px) {
      .container { padding: 16px; }
      .header h1 { font-size: 1.3rem; }
      .status-ppm { font-size: 1.5rem; }
      .stats-grid { grid-template-columns: repeat(2, 1fr); }
    }
  </style>
</head>
<body>
  <div class="container">
    <!-- Header -->
    <div class="header">
      <h1>Smart Guard Command Center</h1>
      <div class="header-badge">
        <span class="dot"></span>
        <span id="uptime-badge">Connecting...</span>
      </div>
    </div>

    <!-- Status Banner -->
    <div id="status-banner" class="status-banner SAFE">
      <span class="status-icon" id="status-icon"></span>
      <div class="status-info">
        <div class="status-label">System Status</div>
        <div class="status-value" id="status-text">Initializing...</div>
      </div>
      <div class="status-ppm" id="status-ppm">-- PPM</div>
    </div>

    <!-- Stats Grid -->
    <div class="stats-grid">
      <div class="stat-card" id="card-min">
        <div class="stat-label">5-Min Minimum</div>
        <div class="stat-value" id="stat-min">--<span class="stat-unit"> PPM</span></div>
      </div>
      <div class="stat-card" id="card-max">
        <div class="stat-label">5-Min Maximum</div>
        <div class="stat-value" id="stat-max">--<span class="stat-unit"> PPM</span></div>
      </div>
      <div class="stat-card" id="card-avg">
        <div class="stat-label">5-Min Average</div>
        <div class="stat-value" id="stat-avg">--<span class="stat-unit"> PPM</span></div>
      </div>
      <div class="stat-card" id="card-trend">
        <div class="stat-label">Trend Direction</div>
        <div class="stat-value" id="stat-trend">--</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Total Readings</div>
        <div class="stat-value" id="stat-total">--</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Alerts (1 Hour)</div>
        <div class="stat-value" id="stat-alerts">--</div>
      </div>
    </div>

    <!-- Live Chart -->
    <div class="card">
      <div class="card-header">
        <div>
          <div class="card-title">Live Telemetry Feed</div>
          <div class="card-subtitle">Last 200 sensor readings from SQLite</div>
        </div>
        <div class="card-subtitle" id="chart-update-time">--</div>
      </div>
      <canvas id="gasChart" height="90"></canvas>
    </div>

    <!-- AI Summary -->
    <div class="card">
      <div class="card-header">
        <div class="card-title">AI Guard Summary</div>
        <div class="card-subtitle" id="ai-cache-age">--</div>
      </div>
      <div class="ai-summary">
        <div class="ai-summary-label">Latest Analysis</div>
        <div id="ai-summary-text">Waiting for AI analysis...</div>
      </div>
    </div>

    <!-- Alert History -->
    <div class="card">
      <div class="card-header">
        <div class="card-title">Alert History</div>
        <div class="card-subtitle">Last 10 AI decisions (stored in SQLite)</div>
      </div>
      <ul class="alert-list" id="alert-list">
        <li class="alert-item"><span class="alert-msg">No alerts yet.</span></li>
      </ul>
    </div>

    <div class="footer">Smart Guard Tri-Core Edge AI System • SQLite Backed • Powered by Gemini 2.5</div>
  </div>

  <script>
    // --- Chart Setup ---
    const ctx = document.getElementById('gasChart').getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 0, 300);
    gradient.addColorStop(0, 'rgba(59, 130, 246, 0.15)');
    gradient.addColorStop(1, 'rgba(59, 130, 246, 0)');

    const chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: [{
          label: 'Gas Level (PPM)',
          data: [],
          borderColor: '#3b82f6',
          backgroundColor: gradient,
          borderWidth: 2,
          fill: true,
          tension: 0.3,
          pointRadius: 0,
          pointHitRadius: 10
        },
        {
          label: 'Warning Threshold',
          data: [],
          borderColor: 'rgba(245, 158, 11, 0.4)',
          borderDash: [8, 4],
          borderWidth: 1,
          fill: false,
          pointRadius: 0
        },
        {
          label: 'Critical Threshold',
          data: [],
          borderColor: 'rgba(239, 68, 68, 0.4)',
          borderDash: [8, 4],
          borderWidth: 1,
          fill: false,
          pointRadius: 0
        }]
      },
      options: {
        responsive: true,
        animation: { duration: 400, easing: 'easeOutQuart' },
        interaction: { intersect: false, mode: 'index' },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: 'rgba(10, 14, 26, 0.9)',
            borderColor: 'rgba(255,255,255,0.1)',
            borderWidth: 1,
            titleColor: '#e8ecf4',
            bodyColor: '#7a8baa',
            padding: 12,
            cornerRadius: 8
          }
        },
        scales: {
          y: {
            suggestedMin: 800, suggestedMax: 2200,
            grid: { color: 'rgba(255,255,255,0.04)' },
            ticks: { color: '#4a5568', font: { size: 11 } }
          },
          x: {
            grid: { display: false },
            ticks: { color: '#4a5568', font: { size: 10 }, maxTicksLimit: 12 }
          }
        }
      }
    });

    // --- Status Icons & Colors ---
    const statusConfig = {
      SAFE:     { icon: '', text: 'All Systems Normal' },
      WARNING:  { icon: '', text: 'Warning — Elevated Levels' },
      CRITICAL: { icon: '', text: 'CRITICAL — Emergency Active' }
    };

    const trendIcons = { RISING: '', FALLING: '', DECREASING: '', STABLE: '' };

    // --- Main Dashboard Update Loop ---
    async function updateDashboard() {
      try {
        const [telRes, statsRes, alertsRes, statusRes] = await Promise.all([
          fetch('/api/telemetry?limit=200'),
          fetch('/api/stats?minutes=5'),
          fetch('/api/alerts?limit=10'),
          fetch('/api/status')
        ]);

        const telemetry = await telRes.json();
        const stats = await statsRes.json();
        const alerts = await alertsRes.json();
        const status = await statusRes.json();

        // Update chart
        chart.data.labels = telemetry.map(d => d.timestamp);
        chart.data.datasets[0].data = telemetry.map(d => d.gasLevel);
        chart.data.datasets[1].data = telemetry.map(() => ${WARNING_THRESHOLD});
        chart.data.datasets[2].data = telemetry.map(() => ${HARD_THRESHOLD});
        chart.update();

        // Latest PPM
        const latest = telemetry.length > 0 ? telemetry[telemetry.length - 1].gasLevel : 0;

        // Status banner
        const currentStatus = status.status;
        const cfg = statusConfig[currentStatus] || statusConfig.SAFE;
        const banner = document.getElementById('status-banner');
        banner.className = 'status-banner ' + currentStatus;
        document.getElementById('status-icon').textContent = cfg.icon;
        document.getElementById('status-text').textContent = cfg.text;
        document.getElementById('status-ppm').textContent = latest + ' PPM';

        // Stats cards
        document.getElementById('stat-min').innerHTML = (stats.min || '--') + '<span class="stat-unit"> PPM</span>';
        document.getElementById('stat-max').innerHTML = (stats.max || '--') + '<span class="stat-unit"> PPM</span>';
        document.getElementById('stat-avg').innerHTML = (stats.avg || '--') + '<span class="stat-unit"> PPM</span>';
        document.getElementById('stat-trend').textContent = (trendIcons[stats.trend] || '') + ' ' + (stats.trend || '--');
        document.getElementById('stat-total').textContent = status.totalReadings.toLocaleString();
        document.getElementById('stat-alerts').textContent = status.alertsLastHour;

        // Trend card coloring
        const trendCard = document.getElementById('card-trend');
        trendCard.className = 'stat-card trend-' + (stats.trend || 'stable').toLowerCase();

        // Uptime badge
        const uptimeMin = Math.floor(status.uptime / 60);
        const uptimeSec = status.uptime % 60;
        document.getElementById('uptime-badge').textContent =
          'Uptime: ' + uptimeMin + 'm ' + uptimeSec + 's • Gemini: ' + status.lastGeminiCall;

        // AI Summary
        if (status.aiCache) {
          document.getElementById('ai-summary-text').textContent = status.aiCache.last_summary;
          document.getElementById('ai-cache-age').textContent = 'Updated: ' + (status.aiCache.updated_at || 'N/A');
        }

        // Alert History
        const alertList = document.getElementById('alert-list');
        if (alerts.length > 0) {
          const newHTML = alerts.map(a => {
            const badgeClass = a.alert_type || 'WARNING';
            return '<li class="alert-item">' +
              '<span class="alert-badge ' + badgeClass + '">' + badgeClass + '</span>' +
              '<span class="alert-msg">' + escapeHtml(a.message) + '</span>' +
              '<span class="alert-time">' + (a.created_at || '') + '</span>' +
            '</li>';
          }).join('');
          if (alertList.innerHTML !== newHTML) {
            alertList.innerHTML = newHTML;
          }
        }

        document.getElementById('chart-update-time').textContent = 'Updated: ' + new Date().toLocaleTimeString();

      } catch (err) {
        console.error('Dashboard update error:', err);
      }
    }

    function escapeHtml(text) {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }

    // Initial load + 3-second refresh
    updateDashboard();
    setInterval(updateDashboard, 3000);
  </script>
</body>
</html>
  `);
});

// ===================================================================
// PERIODIC CLEANUP (Every hour, remove data older than 24 hours)
// ===================================================================
setInterval(() => {
  const cleaned = db.cleanOldData(24, 7);
  if (cleaned.readingsDeleted > 0 || cleaned.alertsDeleted > 0) {
    console.log(`[DB CLEANUP] Removed ${cleaned.readingsDeleted} readings, ${cleaned.alertsDeleted} alerts.`);
  }
}, 3600000);

// ===================================================================
// GRACEFUL SHUTDOWN
// ===================================================================
process.on('SIGINT', () => {
  console.log('\\n[SHUTDOWN] Closing SQLite database...');
  db.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  db.close();
  process.exit(0);
});

// ===================================================================
// START SERVER
// ===================================================================
app.listen(PORT, () => {
  console.log('============================================');
  console.log('  ⚡ Smart Guard — Tri-Core Edge AI System');
  console.log('============================================');
  console.log(`  🌐 Dashboard:  http://localhost:${PORT}`);
  console.log(`  📡 Telemetry:  POST /api/telemetry`);
  console.log(`  📊 Stats API:  GET  /api/stats`);
  console.log(`  📋 Alerts:     GET  /api/alerts`);
  console.log(`  💬 WhatsApp:   POST /api/whatsapp/reply`);
  console.log('  💾 Database:   smart_guard.db (SQLite)');
  console.log('============================================');
});