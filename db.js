/**
 * Smart Guard — SQLite Persistent Storage Layer
 * Uses better-sqlite3 for synchronous, high-performance local storage.
 * 
 * Tables:
 *   telemetry  — Every sensor reading from ESP32/simulator in chronological order
 *   ai_alerts  — Every AI-generated alert (for history & deduplication)
 *   ai_cache   — Single-row cache of the last AI summary (serves WhatsApp without Gemini calls)
 */

const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, 'smart_guard.db');
const db = new Database(DB_PATH);

// Optional: Optimize SQLite for speed
db.pragma('journal_mode = WAL');

// ===================================================================
// SCHEMA INITIALIZATION
// ===================================================================

db.exec(`
  CREATE TABLE IF NOT EXISTS telemetry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    gas_level INTEGER NOT NULL,
    status TEXT DEFAULT 'SAFE',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS ai_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_type TEXT NOT NULL,
    message TEXT NOT NULL,
    gas_level_at_alert INTEGER,
    ml_forecast TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS ai_cache (
    id INTEGER PRIMARY KEY DEFAULT 1,
    last_summary TEXT,
    last_status TEXT,
    last_forecast TEXT,
    last_avg_ppm REAL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Index on created_at for faster time-based queries
  CREATE INDEX IF NOT EXISTS idx_telemetry_created_at ON telemetry(created_at);
  CREATE INDEX IF NOT EXISTS idx_ai_alerts_created_at ON ai_alerts(created_at);
`);

// Ensure the cache row exists
const initCache = db.prepare(`
  INSERT OR IGNORE INTO ai_cache (id, last_summary, last_status, last_forecast, last_avg_ppm) 
  VALUES (1, 'System just started. Awaiting sensor data.', 'SAFE', 'No forecast available yet.', 0)
`);
initCache.run();

// ===================================================================
// PREPARED STATEMENTS (For Speed & Security)
// ===================================================================

const stmtInsertReading = db.prepare(`
  INSERT INTO telemetry (timestamp, gas_level, status) 
  VALUES (?, ?, ?)
`);

const stmtGetRecentReadings = db.prepare(`
  SELECT id, timestamp, gas_level as gasLevel, status, created_at 
  FROM telemetry 
  ORDER BY id DESC 
  LIMIT ?
`);

const stmtGetReadingsSince = db.prepare(`
  SELECT id, timestamp, gas_level as gasLevel, status, created_at 
  FROM telemetry 
  WHERE created_at >= datetime('now', ?)
  ORDER BY id ASC
`);

const stmtGetStats = db.prepare(`
  SELECT 
    MIN(gas_level) as min, 
    MAX(gas_level) as max, 
    ROUND(AVG(gas_level), 1) as avg, 
    COUNT(*) as count
  FROM telemetry 
  WHERE created_at >= datetime('now', ?)
`);

const stmtInsertAlert = db.prepare(`
  INSERT INTO ai_alerts (alert_type, message, gas_level_at_alert, ml_forecast) 
  VALUES (?, ?, ?, ?)
`);

const stmtGetRecentAlerts = db.prepare(`
  SELECT id, alert_type, message, gas_level_at_alert, ml_forecast, created_at 
  FROM ai_alerts 
  ORDER BY id DESC 
  LIMIT ?
`);

const stmtGetAlertCountSince = db.prepare(`
  SELECT COUNT(*) as count 
  FROM ai_alerts 
  WHERE created_at >= datetime('now', ?)
`);

const stmtGetCachedSummary = db.prepare(`
  SELECT * FROM ai_cache WHERE id = 1
`);

const stmtUpdateCachedSummary = db.prepare(`
  UPDATE ai_cache 
  SET last_summary = ?, last_status = ?, last_forecast = ?, last_avg_ppm = ?, updated_at = CURRENT_TIMESTAMP 
  WHERE id = 1
`);

const stmtDeleteOldReadings = db.prepare(`
  DELETE FROM telemetry WHERE created_at < datetime('now', ?)
`);

const stmtDeleteOldAlerts = db.prepare(`
  DELETE FROM ai_alerts WHERE created_at < datetime('now', ?)
`);

// ===================================================================
// EXPORTED FUNCTIONS
// ===================================================================

function insertReading(timestamp, gasLevel, status = 'SAFE') {
  stmtInsertReading.run(timestamp, gasLevel, status);
}

function getRecentReadings(limit = 500) {
  // SQLite returns newest first (DESC), so we reverse to make it chronological
  return stmtGetRecentReadings.all(limit).reverse();
}

function getReadingsSince(minutesAgo = 30) {
  return stmtGetReadingsSince.all(`-${minutesAgo} minutes`);
}

function getStats(minutesAgo = 5) {
  const stats = stmtGetStats.get(`-${minutesAgo} minutes`);
  
  // Calculate trend: Compare the average of the first half of the window to the second half
  const readings = getReadingsSince(minutesAgo);
  let trend = 'STABLE';
  
  if (readings.length > 4) {
    const mid = Math.floor(readings.length / 2);
    const firstHalf = readings.slice(0, mid);
    const secondHalf = readings.slice(mid);
    
    const firstAvg = firstHalf.reduce((sum, r) => sum + r.gasLevel, 0) / firstHalf.length;
    const secondAvg = secondHalf.reduce((sum, r) => sum + r.gasLevel, 0) / secondHalf.length;
    
    const diff = secondAvg - firstAvg;
    if (diff > 10) trend = 'RISING';
    else if (diff < -10) trend = 'DECREASING';
  }
  
  return { ...stats, trend };
}

function insertAlert(alertType, message, gasLevel, mlForecast = '') {
  stmtInsertAlert.run(alertType, message, gasLevel, mlForecast);
}

function getRecentAlerts(limit = 5) {
  return stmtGetRecentAlerts.all(limit);
}

function getAlertCountSince(minutesAgo = 60) {
  return stmtGetAlertCountSince.get(`-${minutesAgo} minutes`).count;
}

function getCachedSummary() {
  return stmtGetCachedSummary.get();
}

function updateCachedSummary(summary, status, forecast, avgPpm = 0) {
  stmtUpdateCachedSummary.run(summary, status, forecast, avgPpm);
}

const stmtGetTotalReadings = db.prepare(`
  SELECT COUNT(*) as total FROM telemetry
`);

function getTotalReadings() {
  return stmtGetTotalReadings.get().total;
}

function cleanOldData(readingHours = 24, alertDays = 7) {
  const readingsResult = stmtDeleteOldReadings.run(`-${readingHours} hours`);
  const alertsResult = stmtDeleteOldAlerts.run(`-${alertDays} days`);
  
  return {
    readingsDeleted: readingsResult.changes,
    alertsDeleted: alertsResult.changes
  };
}

function close() {
  db.close();
}

module.exports = {
  insertReading,
  getRecentReadings,
  getReadingsSince,
  getStats,
  insertAlert,
  getRecentAlerts,
  getAlertCountSince,
  getCachedSummary,
  updateCachedSummary,
  getTotalReadings,
  cleanOldData,
  close
};
