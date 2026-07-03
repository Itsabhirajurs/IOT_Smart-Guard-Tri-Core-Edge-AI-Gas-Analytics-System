/**
 * Project: Smart Home Emergency Gas & Smoke Detector (IoT Cloud Edition)
 * Platform: ESP32 + Blynk IoT Cloud
 * The Final Fix: Hardware Voltage Blocking via Series LED mapped to V-Pins
 */

// ==========================================
// 1. BLYNK CLOUD CREDENTIALS (PASTE FROM YOUR DASHBOARD)
// ==========================================
#define BLYNK_TEMPLATE_ID "TMPL6shx5--VX"
#define BLYNK_TEMPLATE_NAME "Gas Emergency System"
#define BLYNK_AUTH_TOKEN "pSPqmqDXf0pW3qe51v2-zUTYEL5FqY9w"

// ==========================================
// 2. LIBRARIES & WIFI CONFIG
// ==========================================
#include <WiFi.h>
#include <WiFiClient.h>
#include <BlynkSimpleEsp32.h>

char ssid[] = "Abhi";
char pass[] = "10987654321";

// ==========================================
// 3. HARDWARE PINS & THRESHOLDS
// ==========================================
const int MQ135_ANALOG_PIN = 34; 
const int RELAY_SIGNAL_PIN = 27; 
const int ALARM_PIN = 33;        

const int GAS_SAFETY_THRESHOLD = 1800; // Your updated threshold

// The timer object prevents the ESP32 from disconnecting from the cloud
BlynkTimer timer; 

// ==========================================
// 4. CORE PROCESSING LOOP (RUNS EVERY 500ms)
// ==========================================
void checkAirQuality() {
  int rawGasLevel = analogRead(MQ135_ANALOG_PIN);
  
  Serial.print("[TELEMETRY] Gas Level: ");
  Serial.print(rawGasLevel);

  // Stream live data to the Cloud Gauge (V0)
  Blynk.virtualWrite(V0, rawGasLevel);

  if (rawGasLevel > GAS_SAFETY_THRESHOLD) {
    Serial.println(" | !! EMERGENCY !! Smoke detected. Fan ON.");
    
    // Update Cloud Widgets
    Blynk.virtualWrite(V1, "🚨 EMERGENCY: FAN ON");
    Blynk.virtualWrite(V2, 1); // Turn ON Virtual Dashboard LED
    
    // TURN ON FAN
    digitalWrite(RELAY_SIGNAL_PIN, LOW); 
    
    // ALARM RHYTHM (Car Alarm Style: "Kuy... Kuy...")
    for (int i = 0; i < 2; i++) {
      digitalWrite(ALARM_PIN, HIGH); 
      delay(400);                    // Long, heavy ON sound
      digitalWrite(ALARM_PIN, LOW);  
      delay(400);                    // Equal silence between sounds
    }
  } 
  else {
    Serial.println(" | System Safe.");
    
    // Update Cloud Widgets
    Blynk.virtualWrite(V1, "✅ SYSTEM SAFE");
    Blynk.virtualWrite(V2, 0); // Turn OFF Virtual Dashboard LED
    
    // TURN OFF FAN & ALARMS
    digitalWrite(RELAY_SIGNAL_PIN, HIGH);  
    digitalWrite(ALARM_PIN, LOW);
  }
}

// ==========================================
// 5. SYSTEM SETUP
// ==========================================
void setup() {
  Serial.begin(115200);
  
  pinMode(ALARM_PIN, OUTPUT);
  digitalWrite(ALARM_PIN, LOW);
  
  // FIX 1: Change to OUTPUT_OPEN_DRAIN to absolutely force the relay off
  pinMode(RELAY_SIGNAL_PIN, OUTPUT_OPEN_DRAIN); 
  digitalWrite(RELAY_SIGNAL_PIN, HIGH); 
  
  Serial.println("SYSTEM STARTING: Connecting to WiFi & Blynk...");
  
  // Initialize the Cloud Connection
  Blynk.begin(BLYNK_AUTH_TOKEN, ssid, pass);
  
  // FIX 2: Increase interval to 2000ms (2 seconds) so the alarm doesn't overlap
  timer.setInterval(2000L, checkAirQuality);
}

// ==========================================
// 6. CONTINUOUS LOOP (CLOUD KEEPALIVE)
// ==========================================
void loop() {
  // Never put standard delays in this loop, or the cloud will disconnect!
  Blynk.run();
  timer.run();
}