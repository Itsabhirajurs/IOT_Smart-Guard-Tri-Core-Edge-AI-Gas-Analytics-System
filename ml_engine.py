"""
Project: Smart Guard ML Microservice
Engine: Flask + Scikit-Learn (Linear Regression & Isolation Forest)
Port: 5000
"""

from flask import Flask, request, jsonify
import numpy as np
from sklearn.linear_model import LinearRegression
from sklearn.ensemble import IsolationForest

app = Flask(__name__)

# --- ROUTE 1: REAL-TIME PREDICTIVE FORECASTING (LEAKS) ---
@app.route('/predict', methods=['POST'])
def predict():
    data = request.json.get('history', [])
    if len(data) < 5:
        return jsonify({"forecast": "Awaiting more data for ML prediction."})

    X = np.array([[i * 2] for i in range(len(data))])
    y = np.array(data)

    model = LinearRegression().fit(X, y)
    slope = model.coef_[0]
    intercept = model.intercept_

    if slope <= 0.2: 
        return jsonify({"forecast": "Trajectory is stable or falling. No breach predicted."})

    target_time_sec = (1800 - intercept) / slope
    current_time_sec = X[-1][0]
    remaining_minutes = max(0, round((target_time_sec - current_time_sec) / 60, 1))
    velocity_per_min = round(slope * 60, 1)

    return jsonify({
        "forecast": f"Linear Regression detects +{velocity_per_min} PPM/min velocity. Predicting critical 1800 PPM breach in {remaining_minutes} minutes."
    })

# --- ROUTE 2: DAILY HARDWARE DEGRADATION CHECK (DRIFT) ---
@app.route('/maintenance', methods=['POST'])
def maintenance():
    data = request.json.get('history', [])
    
    # We need a larger dataset to calculate statistical norms
    if len(data) < 20:
        return jsonify({"status": "HEALTHY", "message": "Insufficient data for drift analysis."})

    X = np.array(data).reshape(-1, 1)

    # 1. Isolation Forest identifies chaotic data points (True Leaks have many anomalies)
    clf = IsolationForest(contamination=0.1, random_state=42)
    clf.fit(X)
    predictions = clf.predict(X)
    anomaly_rate = list(predictions).count(-1) / len(predictions)

    # 2. Statistical Baselines
    mean_ppm = np.mean(data)
    std_dev = np.std(data)
    
    # FACTORY CALIBRATION CONSTANTS
    DRIFT_THRESHOLD = 1350 

    # THE CORE LOGIC: 
    # If the mean is dangerously high, BUT the variance is low and anomalies are rare...
    # It means the air isn't changing. The sensor itself is permanently stuck at a higher reading.
    if mean_ppm >= DRIFT_THRESHOLD and std_dev < 40 and anomaly_rate < 0.15:
        return jsonify({
            "status": "DEGRADED",
            "message": f"Hardware degradation detected. Baseline drifted to {round(mean_ppm)} PPM with suspiciously low volatility (std dev: {round(std_dev)}). Physical sensor recalibration required."
        })
    
    return jsonify({
        "status": "HEALTHY",
        "message": f"Sensor baseline nominal ({round(mean_ppm)} PPM). Isolation Forest confirms normal environmental noise."
    })

if __name__ == '__main__':
    app.run(port=5000, debug=False)