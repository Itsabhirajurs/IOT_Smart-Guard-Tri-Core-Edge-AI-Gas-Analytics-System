<p align="center">
  <img src="https://img.shields.io/badge/Platform-ESP32-blue?style=for-the-badge&logo=espressif&logoColor=white" />
  <img src="https://img.shields.io/badge/Backend-Node.js-339933?style=for-the-badge&logo=node.js&logoColor=white" />
  <img src="https://img.shields.io/badge/ML_Engine-Python_Flask-3776AB?style=for-the-badge&logo=python&logoColor=white" />
  <img src="https://img.shields.io/badge/AI-Gemini_2.5_Flash-4285F4?style=for-the-badge&logo=google&logoColor=white" />
  <img src="https://img.shields.io/badge/Database-SQLite-003B57?style=for-the-badge&logo=sqlite&logoColor=white" />
  <img src="https://img.shields.io/badge/Gateway-Twilio_WhatsApp-25D366?style=for-the-badge&logo=whatsapp&logoColor=white" />
</p>

<h1 align="center">🛡️ Smart Guard</h1>
<h3 align="center">Tri-Core Edge AI Gas & Smoke Analytics System</h3>

<p align="center">
  <em>We didn't just build a smoke detector. We built a system that <strong>predicts</strong> gas leaks before they happen, detects when the sensor itself is dying, and talks to you on WhatsApp like an intelligent facility guard — all running on a ₹500 microcontroller and a laptop.</em>
</p>

---

## 📸 The System in Action

<p align="center">
  <img src="docs/dashboard_live.png" alt="Smart Guard Command Center — Live Dashboard" width="90%" />
  <br/><em>The real-time command center dashboard during a critical event. Notice the telemetry feed climbing, the status banner pulsing red, and the AI summary at the bottom.</em>
</p>

<p align="center">
  <img src="docs/whatsapp_alerts.png" alt="Two-Way WhatsApp Alerts" width="45%" />
  <br/><em>Real WhatsApp alerts — the system autonomously detects rising levels, warns you, triggers the fan, and then notifies you when the room clears. You can even text it back and ask "What is the current status?" and it replies with live data.</em>
</p>

<p align="center">
  <img src="docs/architecture_flow.png" alt="System Architecture Diagram" width="90%" />
  <br/><em>The Tri-Core architecture: ESP32 edge node → Node.js ingestion hub → Python ML engine + Gemini AI brain → Twilio WhatsApp gateway.</em>
</p>

---

## 📖 Table of Contents

- [What Is This?](#-what-is-this)
- [Why I Built It This Way](#-why-i-built-it-this-way)
- [The Hardware Story (And The Bug That Almost Broke Us)](#-the-hardware-story)
- [System Architecture — The Tri-Core Model](#-system-architecture--the-tri-core-model)
- [File-by-File Walkthrough](#-file-by-file-walkthrough)
- [How the ML Actually Works](#-how-the-ml-actually-works)
- [The 3-Tier AI Rate Limiting Gate](#-the-3-tier-ai-rate-limiting-gate)
- [Two-Way WhatsApp — Not Just Alerts, Conversations](#-two-way-whatsapp--not-just-alerts-conversations)
- [The Simulation Environment](#-the-simulation-environment)
- [How to Run This Yourself](#-how-to-run-this-yourself)
- [Environment Variables](#-environment-variables)
- [Tech Stack](#-tech-stack)
- [Bugs We Fought and Won](#-bugs-we-fought-and-won)
- [License](#-license)

---

## 🤔 What Is This?

Think about your typical gas detector at home. It does one thing: if the gas crosses a number, it screams. That's it. It's **reactive** — it only knows something is wrong *after* it's already dangerous.

We wanted something fundamentally different.

**Smart Guard is a predictive system.** It does three things a normal detector physically cannot do:

### 1. 🔮 It Predicts Leaks Before They Happen
A Linear Regression model watches your gas readings over time. If values are climbing at, say, +14 PPM/min, it does the math and tells you:
> *"At this rate, you'll breach the 1800 PPM critical limit in 18.6 minutes."*

You get warned *before* the alarm even needs to go off.

### 2. 🩺 It Detects When the Sensor Itself is Dying
Gas sensors physically degrade over months. Their baseline reading drifts upward even when the air is perfectly clean. An **Isolation Forest** anomaly detection model catches this — if the sensor's average is suspiciously high but the variance is unusually low (meaning the air isn't actually changing, the sensor hardware is failing), it flags a maintenance alert.

### 3. 💬 It Talks to You on WhatsApp
Not just one-way alerts. You can *text it back*. Ask "How's the room right now?" and Gemini AI reads the live SQLite database, the ML predictions, the historical trends — and replies with a personalized 3-sentence status report. Like chatting with an AI security guard who's been watching your facility 24/7.

---

## 💡 Why I Built It This Way

### Why not just use the ESP32 alone?

Because the ESP32 is a microcontroller with ~520 KB of RAM. It's incredible at one thing: reading sensors fast and toggling relay pins in microseconds. But it cannot:

- Run Python or Scikit-Learn
- Host an Express web server
- Store months of historical data
- Call the Gemini API
- Send WhatsApp messages

So we **decoupled** the system. The ESP32 does what it's best at (hardware control), and everything else — the data science, the AI reasoning, the communication — runs on a laptop backend that the ESP32 feeds data into.

### Why three separate engines (not one monolith)?

**Safety-critical latency.** If someone's house is filling with gas at 1900 PPM, I can't afford to wait 3 seconds for a Python ML model to finish processing, or 5 seconds for Gemini to generate a response. The exhaust fan needs to turn on *instantly*.

That's why the Node.js server has a **hardcoded hardware failsafe** — if the raw value exceeds 1800 PPM, it bypasses ALL AI and ML processing and fires the relay command immediately. The ML and AI run asynchronously in the background. Safety first, intelligence second.

---

## ⚡ The Hardware Story

### The Offline Circuit Setup

Here's what we physically wired together:

| Component | Pin | Role |
|---|---|---|
| **MQ-135 Gas Sensor** | Analog Pin 34 | Reads air quality (raw PPM analog value) |
| **5V Relay Module** | Digital Pin 27 | Drives the DC exhaust fan (active-low trigger) |
| **Buzzer + LED Strobe** | Digital Pin 33 | Parallel alarm — audible + visual emergency alert |
| **ESP32 DevKit v1** | — | The brain. 3.3V logic, WiFi-enabled microcontroller |

### Power Architecture
```
USB 5V ──► ESP32 (3.3V logic internally)
        ──► Relay Module VCC (needs 5V to energize the electromagnet)
        ──► MQ-135 VCC (5V heater coil for gas detection)
```

### 🐛 The Hardware Bug That Almost Broke Everything

This is the story of the **1.7V phantom latch**.

The relay module is powered by 5V. The ESP32's GPIO outputs 3.3V. When the ESP32 sends a `HIGH` signal (meaning "turn OFF the relay"), there's a 1.7V difference:

```
5V (relay VCC) - 3.3V (ESP32 HIGH) = 1.7V residual leakage
```

That 1.7V was enough to keep the relay's electromagnet **permanently energized**. The fan would never turn off. We literally could not shut the relay down from software.

We tried every software hack in the book:
- `INPUT_PULLUP` mode — didn't work
- `OUTPUT_OPEN_DRAIN` — partially helped but unreliable
- External pull-up resistors — still leaked

### ✅ The Fix: "The LED Dam"

We placed a standard red LED **in series** on the signal wire between the ESP32 GPIO and the relay input.

**Why does this work?**

A standard LED has a forward voltage drop of approximately **~2.0V**. This means:

- **During OFF state (ESP32 sends HIGH / 3.3V):**  
  The 1.7V leakage tries to flow, but the LED requires 2.0V minimum to conduct. `1.7V < 2.0V` → **current is blocked.** The relay shuts off cleanly.

- **During EMERGENCY (ESP32 sends LOW / 0V):**  
  The full 5V from the relay module flows through the signal path. `5V > 2.0V` → the LED conducts, lights up, and the relay triggers the exhaust fan.

```
ESP32 Pin 27 ──►[LED]──► Relay IN
                  │
              (Blocks 1.7V leakage)
              (Passes 5V emergency signal)
```

The LED literally acts as a **voltage dam** — blocking the trickle, passing the flood. And as a bonus, it lights up when the relay is active, giving us a free visual indicator.

---

## 🏗️ System Architecture — The Tri-Core Model

The system is built on three independent processing cores that work together but can fail independently without taking down the whole system.

```
┌─────────────────────────────────────────────────────────────────────┐
│                        SMART GUARD SYSTEM                          │
│                                                                     │
│  ┌─────────────┐    ┌──────────────────┐    ┌───────────────────┐  │
│  │   EDGE       │    │   CORE 1          │    │  CLOUD SERVICES   │  │
│  │   DEVICE     │    │   Node.js         │    │                   │  │
│  │             ├────►│   Express         │    │  ┌─────────────┐  │  │
│  │  ESP32      │    │   SQLite DB       ├───►│  │ Gemini 2.5  │  │  │
│  │  MQ-135     │    │   Port 3000       │    │  │ Flash       │  │  │
│  │  Relay      │    │                   │    │  └──────┬──────┘  │  │
│  │  Buzzer     │    │   ┌───────────┐   │    │         │         │  │
│  └─────────────┘    │   │ Dashboard │   │    │  ┌──────▼──────┐  │  │
│                     │   │ Chart.js  │   │    │  │  Twilio     │  │  │
│  ┌─────────────┐    │   └───────────┘   │    │  │  WhatsApp   │  │  │
│  │   CORE 2     │    │                   │    │  └──────┬──────┘  │  │
│  │   Python    ◄────┤                   │    │         │         │  │
│  │   Flask     │    └──────────────────┘    │  ┌──────▼──────┐  │  │
│  │   Scikit    │                            │  │  User's     │  │  │
│  │   Port 5000 │                            │  │  Phone      │  │  │
│  └─────────────┘                            │  └─────────────┘  │  │
│                                              └───────────────────┘  │
└─────────────────────────────────────────────────────────────────────┘
```

### Core 1: The Ingestion & Command Hub — `server.js` (Node.js/Express)

This is the **central nervous system**. Every piece of data flows through it.

- **Receives** telemetry from ESP32 (or simulator) every 2 seconds via `POST /api/telemetry`
- **Stores** every reading in SQLite with timestamps and status tags
- **Runs** the instant hardware failsafe (>1800 PPM = immediate fan + alert, no AI delays)
- **Calls** Python ML engine for trend forecasting and drift diagnostics
- **Calls** Gemini AI for contextual alert generation (with 3-tier rate limiting)
- **Dispatches** WhatsApp alerts via Twilio
- **Serves** the premium real-time dashboard
- **Handles** two-way WhatsApp webhook (users can text back)

### Core 2: The Mathematical Engine — `ml_engine.py` (Python/Flask/Scikit-Learn)

A dedicated microservice running on port 5000. It never touches the database directly — Node.js sends it data arrays and it returns predictions.

- **`/predict`** — Real-time Linear Regression forecasting (growth velocity + time-to-breach)
- **`/maintenance`** — Isolation Forest anomaly detection for hardware drift diagnostics

### Core 3: The Generative AI Brain — Gemini 2.5 Flash

Not a separate server — integrated into `server.js` via the `@google/generative-ai` SDK. But it's logically a separate core because:

- It has its own rate limiting gates
- It generates natural-language alerts that are contextually aware of history
- It powers the two-way WhatsApp conversation endpoint

---

## 📂 File-by-File Walkthrough

Here's every file in the repository and exactly what it does. No mystery code.

### `server.js` — The Command Server (979 lines)

The big one. This is where everything comes together.

| Section | Lines | What It Does |
|---|---|---|
| Config & Credentials | 1-51 | Loads `.env`, sets thresholds (1800 critical, 1500 warning), initializes Gemini model |
| ML Fetch Helper | 60-72 | `getPythonMlForecast()` — sends data array to Python and gets a prediction string back |
| WhatsApp Dispatcher | 77-110 | `dispatchNotification()` — prints to terminal, logs to SQLite, updates AI cache, sends Twilio message |
| Telemetry Ingestion | 115-146 | `POST /api/telemetry` — stores readings, triggers instant hardware failsafe if >1800 PPM |
| AI Analysis Loop | 151-308 | `runAiAnalysis()` — the 3-tier rate-limited Gemini analysis engine (runs every 60s) |
| Maintenance Cron | 314-342 | `runDailyMaintenanceCheck()` — calls Python's Isolation Forest for sensor drift diagnostics |
| WhatsApp Webhook | 347-415 | `POST /api/whatsapp/reply` — cache-first two-way WhatsApp conversation handler |
| REST API | 420-460 | `GET` endpoints for telemetry, stats, alerts, and system status |
| Dashboard UI | 465-938 | Complete HTML/CSS/JS dashboard embedded in Express — Chart.js, glassmorphism, auto-refresh |
| Cleanup & Shutdown | 941-979 | Hourly DB cleanup cron + graceful `SIGINT`/`SIGTERM` handlers |

### `db.js` — The SQLite Persistence Layer (228 lines)

The entire database abstraction. Every SQL query is a prepared statement for speed and security.

**Tables:**
| Table | Purpose |
|---|---|
| `telemetry` | Every sensor reading (timestamp, gas_level, status, created_at) |
| `ai_alerts` | Every AI-generated alert (type, message, gas_level, ml_forecast, created_at) |
| `ai_cache` | Single-row cache of the last AI summary (serves WhatsApp without Gemini calls) |

**Key features:**
- WAL mode enabled for concurrent read/write performance
- Indexed on `created_at` for fast time-range queries
- Trend calculation: splits the time window in half, compares averages → RISING / DECREASING / STABLE
- Auto-cleanup: removes readings older than 24 hours, alerts older than 7 days

### `ml_engine.py` — The Python ML Microservice (79 lines)

Small but powerful. Two endpoints, two ML models.

**`POST /predict`** — Linear Regression leak forecasting:
```python
# Each reading is 2 seconds apart
X = [[0], [2], [4], [6], ...]  # Time in seconds
y = [1200, 1215, 1230, 1248, ...]  # Gas levels

model = LinearRegression().fit(X, y)
slope = model.coef_[0]  # PPM per second

# If slope > 0.2, calculate time to breach 1800 PPM
remaining_minutes = (1800 - intercept) / slope / 60
```

**`POST /maintenance`** — Isolation Forest drift detection:
```python
# If mean PPM > 1350 AND std_dev < 40 AND anomaly_rate < 15%
# → Sensor is degraded (high baseline, low noise = hardware failure)
# → NOT a gas leak (real leaks have high variance and many anomalies)
```

### `simulator.js` — The ESP32 Hardware Simulator (66 lines)

Because you can't test ML models with real gas leaks in your apartment.

Press a key to change the scenario:
| Key | Scenario | Gas Range |
|---|---|---|
| `N` | Normal air quality | 1200 - 1300 PPM |
| `W` | Warning band (elevated but not critical) | 1500 - 1650 PPM |
| `L` | Slow micro-leak (continuous upward drift) | +5-15 PPM every 2s |
| `S` | Instant spike / critical event | > 1850 PPM (instant jump) |
| `C` | Room clearing (ventilation active) | Rapid drop to 1200 |

Every 2 seconds, it sends a reading with ±10 PPM random jitter to `http://localhost:3000/api/telemetry`.

### `Arduini_ESP32.ino` — The Real ESP32 Firmware (108 lines)

The actual Arduino firmware that was flashed onto the physical ESP32. This is the original Blynk Cloud version — it reads the MQ-135, streams to Blynk virtual pins, and controls the relay + buzzer.

> **Note:** In production, this firmware was adapted to POST directly to the Node.js server instead of Blynk. The Blynk version is preserved here as the original working code from the hardware testing phase.

---

## 🧠 How the ML Actually Works

### Predictive Forecasting — Catching Leaks Early

This isn't just checking "is the number high?" — it's checking "is the number *getting higher*, and how fast?"

```
Time (seconds):    0    2    4    6    8    10   12   14   16   18
Gas Level (PPM): 1220 1234 1251 1268 1289 1305 1324 1341 1360 1382
                                                          ↑
                                            Linear Regression sees a slope
                                            of +8.9 PPM per reading
                                            = +267 PPM/min velocity

                                            At this rate:
                                            1800 PPM breach in ~1.6 minutes
```

The model doesn't just cry wolf at a high number — it watches the *trajectory*. If the trend is flat or falling (`slope <= 0.2`), it stays quiet. If it's climbing, it tells you exactly when disaster will strike.

### Sensor Drift Diagnostics — Is It The Air or The Hardware?

Here's the clever distinction:

| Scenario | Mean PPM | Std Deviation | Anomaly Rate | Diagnosis |
|---|---|---|---|---|
| Real gas leak | 1400+ | High (>80) | High (>20%) | ⚠️ Actual danger — chaotic readings |
| Sensor degradation | 1400+ | Low (<40) | Low (<15%) | 🔧 Hardware failing — stable but high baseline |
| Normal operation | ~1200 | Normal (40-80) | Normal (5-10%) | ✅ Healthy |

If the numbers are high but suspiciously calm, it's not the air — it's the sensor drifting. That distinction saves false alarms and catches real hardware failures.

---

## 🚦 The 3-Tier AI Rate Limiting Gate

We didn't want to burn through Gemini API quotas or spam the user with 50 identical WhatsApp messages. So we built a 3-stage funnel that filters 95% of unnecessary AI calls.

```
Every 60 seconds, the analysis loop runs:

    ┌───────────────────────────────┐
    │  GATE 1: DATA GATE           │
    │  Is the reading < 1500 PPM   │
    │  AND system is already SAFE? │──── YES ──► SKIP (no point calling AI)
    │                               │
    └───────────┬───────────────────┘
                │ NO (something interesting)
                ▼
    ┌───────────────────────────────┐
    │  GATE 2: COOLDOWN GATE       │
    │  Has 5 min passed since the  │
    │  last Gemini call?           │
    │  (10 min if >3 alerts/hour)  │──── NO ──► SKIP (too soon)
    │                               │
    └───────────┬───────────────────┘
                │ YES (enough time passed)
                ▼
    ┌───────────────────────────────┐
    │  GATE 3: CHANGE GATE         │
    │  Has the avg PPM shifted by  │
    │  more than 50 PPM since the  │
    │  last AI call?               │──── NO ──► SKIP (nothing changed)
    │                               │
    └───────────┬───────────────────┘
                │ YES (meaningful change)
                ▼
        ╔═══════════════════╗
        ║  CALL GEMINI AI   ║
        ║  Generate alert   ║
        ╚═══════════════════╝
```

**Cooldown bypass exceptions:** Even if the cooldown hasn't expired, the system will call Gemini if:
- The system was in WARNING/CRITICAL but levels just dropped below 1500 (recovery!)
- The highest recorded value dropped by 50+ PPM (significant cooling)

This ensures the user always gets notified when the danger passes, not just when it arrives.

---

## 💬 Two-Way WhatsApp — Not Just Alerts, Conversations

This isn't a one-way notification pipe. It's a **conversational gateway**.

### Outbound: System → You
When something happens (leak detected, levels rising, room cleared), the system composes a message using Gemini AI with real data and sends it via Twilio WhatsApp.

Example outbound alerts:
```
[Hardware Failsafe Triggered] - 10:24:08 am

🔴 CRITICAL BREACH: Sensor reads 1956 PPM (Limit: 1800 PPM).
📊 Last 5 min stats: Min 1166 | Max 1956 | Avg 1330.2 PPM | Trend: RISING
⚡ Exhaust fan relay engaged immediately.
```

```
[Guard AI Analysis] - 10:24:15 am

⚠️ WARNING: Gas levels are RISING rapidly! Current: 1533 PPM (Warning Band: 1500 PPM).
📊 Last 5 min stats: Min 1166 | Max 1556 PPM.
⚡ ML Prediction: +49.5 PPM/min velocity. Critical 1800 PPM breach predicted in 5.1 minutes.
Please monitor closely. Prepare for potential exhaust fan activation.
```

### Inbound: You → System
Text the Twilio number anything — "What's happening?", "Give me a status update", "How's the room?" — and the webhook:

1. **Checks the AI cache first** (saves a Gemini call if fresh data exists within 2 minutes)
2. If cache is stale, feeds Gemini the live SQLite data, ML predictions, and your question
3. Gemini replies as an AI facility guard with exact PPM values, trends, and forecasts
4. Response is sent back via Twilio and cached for future queries

### The Ngrok Tunnel
Since the Node.js server runs locally, we use Ngrok to expose it to the internet:
```bash
npx ngrok http 3000
```
The Ngrok URL is pasted into Twilio's webhook configuration so incoming WhatsApp messages can reach our local server.

---

## 🎮 The Simulation Environment

Real gas leaks are hard to test in a bedroom. So `simulator.js` generates mathematically realistic sensor data.

**How it works:**
- Sends a `POST` request to the server every 2 seconds (mimicking ESP32's `BlynkTimer` interval)
- Adds ±10 PPM random noise on every reading (mimicking electrical jitter from the MQ-135)
- Smoothly transitions between scenarios (doesn't instantly jump, uses acceleration/deceleration curves)
- Clears faster than it rises (simulating ventilation being more effective than leak injection)

**Run the simulator:**
```bash
node simulator.js
```
Then press keys to switch scenarios in real-time. You'll see the dashboard respond live.

---

## 🚀 How to Run This Yourself

### Prerequisites

| Tool | Version | Purpose |
|---|---|---|
| Node.js | 18+ | Backend server + simulator |
| Python | 3.8+ | ML microservice |
| pip | Latest | Python package manager |
| Git | Latest | Version control |

### Step 1: Clone the Repository
```bash
git clone https://github.com/Itsabhirajurs/IOT_Smart-Guard-Tri-Core-Edge-AI-Gas-Analytics-System.git
cd IOT_Smart-Guard-Tri-Core-Edge-AI-Gas-Analytics-System
```

### Step 2: Install Node.js Dependencies
```bash
npm install
```

### Step 3: Install Python Dependencies
```bash
pip install flask numpy scikit-learn
```

### Step 4: Set Up Environment Variables
```bash
cp .env.example .env
# Edit .env with your actual API keys
```

You'll need:
- **Gemini API Key** — Get one from [Google AI Studio](https://aistudio.google.com/app/apikey)
- **Twilio Credentials** — Sign up at [Twilio Console](https://console.twilio.com) and activate the WhatsApp Sandbox
- **Your WhatsApp Number** — In Twilio's `whatsapp:+91XXXXXXXXXX` format

### Step 5: Launch All Three Engines

Open **4 separate terminal windows**:

```bash
# Terminal 1: Python ML Engine
python ml_engine.py

# Terminal 2: Node.js Command Server
node server.js

# Terminal 3: Hardware Simulator (or connect real ESP32)
node simulator.js

# Terminal 4: (Optional) Ngrok Tunnel for WhatsApp Webhook
npx ngrok http 3000
```

### Step 6: Open the Dashboard
Navigate to **http://localhost:3000** in your browser. You should see the live command center with real-time telemetry data.

### Step 7: Test Scenarios
In the simulator terminal, press:
- `N` for normal air → dashboard shows SAFE (green)
- `W` for warning band → watch Gemini analyze and send WhatsApp alert
- `L` for micro-leak → ML predicts time-to-breach in real-time
- `S` for critical spike → instant hardware failsafe triggers
- `C` to clear → system detects recovery and notifies you

---

## 🔐 Environment Variables

| Variable | Purpose | Where to Get It |
|---|---|---|
| `GEMINI_API_KEY` | Powers the AI analysis and conversational gateway | [Google AI Studio](https://aistudio.google.com/app/apikey) |
| `TWILIO_ACCOUNT_SID` | Twilio account identifier for WhatsApp messaging | [Twilio Console](https://console.twilio.com) |
| `TWILIO_AUTH_TOKEN` | Twilio authentication token | [Twilio Console](https://console.twilio.com) |
| `MY_PHONE_NUMBER` | Your WhatsApp number (format: `whatsapp:+91XXXXXXXXXX`) | Your phone |

> ⚠️ **The `.env` file is gitignored.** Never commit your API keys. Use `.env.example` as a template.

---

## 🛠️ Tech Stack

| Layer | Technology | Role |
|---|---|---|
| **Edge Device** | ESP32 + MQ-135 + 5V Relay | Physical gas sensing and fan control |
| **Backend Server** | Node.js + Express | Central command hub, API routing, dashboard serving |
| **Database** | SQLite (better-sqlite3) | Persistent telemetry storage with WAL mode |
| **ML Engine** | Python + Flask + Scikit-Learn | Linear Regression forecasting + Isolation Forest diagnostics |
| **AI Brain** | Google Gemini 2.5 Flash | Contextual alert generation + conversational replies |
| **Communication** | Twilio WhatsApp API | Two-way messaging gateway |
| **Dashboard** | Chart.js + Custom CSS | Real-time telemetry visualization |
| **Tunneling** | Ngrok | Exposes local server for WhatsApp webhooks |
| **Firmware** | Arduino IDE (C++) | ESP32 sensor reading and relay control |

---

## 🐛 Bugs We Fought and Won

### 1. The 1.7V Relay Latch (Hardware)
**Problem:** Relay wouldn't turn off because of voltage mismatch between ESP32 (3.3V) and relay module (5V).  
**Fix:** Series LED voltage dam (2.0V forward drop blocks 1.7V leakage).

### 2. Gemini API Spam (Software)
**Problem:** Without rate limiting, the system called Gemini every 2 seconds and hit the 429 rate limit in under a minute.  
**Fix:** Built the 3-tier gate system (Data Gate → Cooldown Gate → Change Gate).

### 3. WhatsApp Notification Fatigue
**Problem:** During a sustained warning period, the user got bombarded with near-identical messages.  
**Fix:** The Change Gate only passes if PPM has shifted by >50 since the last alert. Cooldown extends to 10 minutes if >3 alerts were sent in the past hour.

### 4. SQLite Memory Bloat
**Problem:** Storing a reading every 2 seconds = 43,200 rows per day. The database would grow indefinitely.  
**Fix:** Hourly cleanup cron removes readings older than 24 hours and alerts older than 7 days.

### 5. Blynk to Custom Backend Migration
**Problem:** Blynk Cloud was great for quick prototyping but couldn't support custom ML pipelines or AI integration.  
**Fix:** Pivoted to a fully custom Node.js backend while preserving the original ESP32 firmware for reference.

### 6. Dashboard Data Flash
**Problem:** Chart.js would flash white on every update cycle because the entire dataset was being replaced.  
**Fix:** Used `chart.update()` with existing dataset mutation instead of destroying and recreating the chart.

---

## 📄 License

This project was built as part of a Master's program IoT coursework. Feel free to use it as a reference, learn from it, or build on top of it.

---

<p align="center">
  <em>Built with frustration, caffeine, and a lot of serial monitor debugging. 🔧☕</em>
</p>

<p align="center">
  <strong>Abhiraj S</strong> · <a href="https://github.com/Itsabhirajurs">@Itsabhirajurs</a>
</p>
