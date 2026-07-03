/**
 * ESP32 Hardware Simulator v2.0
 * Features targeted anomaly bands for AI context testing.
 */

const ENDPOINT = "http://localhost:3000/api/telemetry";

let currentGasLevel = 1200;
let targetGasLevel = 1200;
let isLeaking = false;

console.log("🔋 ESP32 Smart Simulator Booting Up...");
console.log("=========================================");
console.log("[N] - NORMAL Air (1200 - 1300)");
console.log("[W] - WARNING Band (1500 - 1650)");
console.log("[L] - LEAK (Slow continuous rise)");
console.log("[S] - SPIKE / CRITICAL (> 1850)");
console.log("[C] - CLEAR (Rapid return to Normal)");
console.log("=========================================\n");

process.stdin.on('data', (data) => {
    const key = data.toString().trim().toUpperCase();
    isLeaking = false; // Reset leak state on new command

    if (key === 'N') {
        targetGasLevel = 1250;
        console.log("🟢 Set to NORMAL band.");
    } else if (key === 'W') {
        targetGasLevel = 1550;
        console.log("🟡 Set to WARNING band. Holding steady.");
    } else if (key === 'L') {
        isLeaking = true;
        console.log("⚠️ LEAK INITIATED. Values will drift upward.");
    } else if (key === 'S') {
        targetGasLevel = 1950;
        currentGasLevel = 1950; // Instant jump
        console.log("🔥 SPIKE INJECTED!");
    } else if (key === 'C') {
        targetGasLevel = 1200;
        console.log("💨 CLEARING ROOM. Levels dropping.");
    }
});

setInterval(async () => {
    let noise = Math.floor(Math.random() * 21) - 10; // +/- 10 noise

    // Move current level toward target level smoothly
    if (currentGasLevel < targetGasLevel && !isLeaking) currentGasLevel += 15;
    if (currentGasLevel > targetGasLevel && !isLeaking) currentGasLevel -= 25; // Clears faster than it rises

    // Apply continuous leak drift if active
    if (isLeaking) currentGasLevel += (Math.floor(Math.random() * 10) + 5);

    currentGasLevel += noise;
    if (currentGasLevel < 1000) currentGasLevel = 1000 + Math.abs(noise);

    console.log(`[SENSOR] Reading: ${currentGasLevel} PPM`);

    try {
        await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rawGasLevel: currentGasLevel })
        });
    } catch (err) { }
}, 2000);