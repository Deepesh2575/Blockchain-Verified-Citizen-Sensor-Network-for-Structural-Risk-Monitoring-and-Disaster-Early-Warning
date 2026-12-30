"use client";

import { useEffect, useRef, useState } from "react";
import { gatewayAuthHeaders, gatewayOrigin } from "@/lib/command/gateway";
import { Activity, AlertTriangle, Battery, MapPin, Radio, Shield, Zap } from "lucide-react";

export default function MobileSensorCompanion() {
  const [deviceId, setDeviceId] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("Field Phone");
  const [isSensing, setIsSensing] = useState(false);
  const [useSimWalk, setUseSimWalk] = useState(false);
  const [coords, setCoords] = useState<{ lat: number; lon: number; acc: number | null; speed: number }>({
    lat: 28.6139,
    lon: 77.2090,
    acc: null,
    speed: 0,
  });
  const [accel, setAccel] = useState({ x: 0, y: 0, z: 9.81, mag: 9.81 });
  const [peakHz, setPeakHz] = useState(0.5);
  const [staLta, setStaLta] = useState(1.0);
  const [anomalyScore, setAnomalyScore] = useState(0.06);
  const [batteryPct, setBatteryPct] = useState<number | null>(85);
  const [statusText, setStatusText] = useState("READY TO CONNECT");
  const [sensorRef, setSensorRef] = useState<string | null>(null);
  const [alertBanner, setAlertBanner] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>(["Mobile Web Edge Sensor initialized."]);

  const coordsRef = useRef(coords);
  const accelRef = useRef(accel);
  const anomalyRef = useRef(anomalyScore);
  const staLtaRef = useRef(staLta);
  const peakHzRef = useRef(peakHz);
  const batteryRef = useRef(batteryPct);
  const walkAngleRef = useRef(0);

  useEffect(() => {
    coordsRef.current = coords;
  }, [coords]);
  useEffect(() => {
    accelRef.current = accel;
  }, [accel]);
  useEffect(() => {
    anomalyRef.current = anomalyScore;
  }, [anomalyScore]);
  useEffect(() => {
    staLtaRef.current = staLta;
  }, [staLta]);
  useEffect(() => {
    peakHzRef.current = peakHz;
  }, [peakHz]);
  useEffect(() => {
    batteryRef.current = batteryPct;
  }, [batteryPct]);

  const appendLog = (msg: string) => {
    setLogs((prev) => [`[${new Date().toLocaleTimeString()}] ${msg}`, ...prev].slice(0, 20));
  };

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      const savedId = window.localStorage.getItem("csn_mobile_device_id");
      const id = savedId || `web_phone_${Math.random().toString(36).slice(2, 10)}`;
      if (!savedId) window.localStorage.setItem("csn_mobile_device_id", id);
      setDeviceId(id);

      const ua = navigator.userAgent || "";
      const modelGuess = /Android/i.test(ua)
        ? "Android Mobile Web"
        : /iPhone|iPad/i.test(ua)
        ? "iOS Mobile Web"
        : "Mobile Browser Node";
      setDeviceLabel(`${modelGuess} (${id.slice(-4).toUpperCase()})`);
    }, 0);

    if ("getBattery" in navigator) {
      (navigator as unknown as { getBattery: () => Promise<{ level: number }> })
        .getBattery()
        .then((b) => setBatteryPct(Math.round(b.level * 100)))
        .catch(() => {});
    }
    return () => window.clearTimeout(timeoutId);
  }, []);

  useEffect(() => {
    if (!isSensing) return;

    let watchId: number | null = null;
    if (!useSimWalk && "geolocation" in navigator) {
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          setCoords({
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            acc: pos.coords.accuracy,
            speed: pos.coords.speed ?? 0,
          });
        },
        (err) => {
          appendLog(`GPS fallback (${err.message}). Using interactive/sim walk.`);
          setUseSimWalk(true);
        },
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 5000 }
      );
    }

    const onMotion = (e: DeviceMotionEvent) => {
      const a = e.accelerationIncludingGravity || e.acceleration;
      if (!a) return;
      const x = Number(a.x || 0);
      const y = Number(a.y || 0);
      const z = Number(a.z || 9.81);
      const mag = Math.sqrt(x * x + y * y + z * z);
      setAccel({ x, y, z, mag });

      const delta = Math.abs(mag - 9.81);
      if (delta > 3.5) {
        const ratio = Math.min(8, 1 + delta / 1.5);
        setStaLta(Number(ratio.toFixed(2)));
        setPeakHz(2.4);
        setAnomalyScore(Number(Math.min(0.98, 0.4 + delta / 10).toFixed(2)));
      }
    };

    window.addEventListener("devicemotion", onMotion);

    const timer = window.setInterval(async () => {
      if (useSimWalk) {
        walkAngleRef.current += 0.25;
        setCoords((prev) => ({
          lat: Number((prev.lat + Math.sin(walkAngleRef.current) * 0.00018).toFixed(6)),
          lon: Number((prev.lon + Math.cos(walkAngleRef.current) * 0.00018).toFixed(6)),
          acc: 5.0,
          speed: 1.5,
        }));
      }

      const c = coordsRef.current;
      const a = accelRef.current;
      try {
        const res = await fetch(`${gatewayOrigin()}/api/telemetry/heartbeat`, {
          method: "POST",
          headers: { ...gatewayAuthHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({
            deviceId,
            deviceLabel,
            deviceModel: navigator.userAgent.includes("Mobile") ? "Mobile Web Sensor" : "Browser Sensor",
            sourceType: "web-mobile",
            timestamp: Date.now(),
            latitude: c.lat,
            longitude: c.lon,
            accuracyM: c.acc,
            speedMps: c.speed,
            batteryPct: batteryRef.current,
            isSensing: true,
            accelX: Number(a.x.toFixed(3)),
            accelY: Number(a.y.toFixed(3)),
            accelZ: Number(a.z.toFixed(3)),
            accelMag: Number(a.mag.toFixed(3)),
            peakFrequencyHz: peakHzRef.current,
            staLtaRatio: staLtaRef.current,
            aiAnomalyScore: anomalyRef.current,
            peersCount: 2,
          }),
        });
        const body = await res.json();
        if (res.ok) {
          setSensorRef(body.sensorRef);
          setStatusText(`STREAMING LIVE (${body.status})`);
          if (Array.isArray(body.commands)) {
            for (const cmd of body.commands) {
              appendLog(`CMD FROM AUTHORITY: ${cmd.commandType}`);
              if (cmd.commandType === "EVACUATE") {
                setAlertBanner("EVACUATE IMMEDIATELY — AUTHORITY COMMAND RECEIVED");
                if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
              } else if (cmd.commandType === "PING") {
                setAlertBanner("PING RECEIVED FROM COMMAND CENTER");
                if (navigator.vibrate) navigator.vibrate(200);
              }
            }
          }
        } else {
          setStatusText(`ERROR: ${body.error || res.status}`);
        }
      } catch (err) {
        setStatusText("GATEWAY UNREACHABLE");
        appendLog(err instanceof Error ? err.message : "Network error");
      }

      // Decay simulated quake spike back down smoothly
      setAnomalyScore((prev) => (prev > 0.15 ? Number((prev * 0.78).toFixed(2)) : 0.06));
      setStaLta((prev) => (prev > 1.2 ? Number((1 + (prev - 1) * 0.7).toFixed(2)) : 1.0));
    }, 2000);

    return () => {
      if (watchId !== null && "geolocation" in navigator) {
        navigator.geolocation.clearWatch(watchId);
      }
      window.removeEventListener("devicemotion", onMotion);
      window.clearInterval(timer);
    };
  }, [isSensing, useSimWalk, deviceId, deviceLabel]);

  const triggerShakeSpike = () => {
    setAccel({ x: 3.9, y: -4.2, z: 14.8, mag: 15.87 });
    setPeakHz(2.38);
    setStaLta(5.2);
    setAnomalyScore(0.95);
    appendLog("Injected 2.38 Hz structural seismic spike -> sending CRITICAL telemetry");
  };

  return (
    <div className="h-screen w-full overflow-y-auto bg-[#040914] text-slate-200">
      <div className="min-h-full p-4 font-mono flex flex-col gap-4 max-w-md mx-auto">
      <div className="flex items-center justify-between border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <Shield className="w-6 h-6 text-cyan-400" />
          <div>
            <div className="text-sm font-bold text-white">SIH 2026 MOBILE SENSOR</div>
            <div className="text-[10px] text-cyan-400">{sensorRef || "Pending link"}</div>
          </div>
        </div>
        <div className="flex items-center gap-1 text-xs text-emerald-400">
          <Battery className="w-4 h-4" /> {batteryPct ?? "--"}%
        </div>
      </div>

      {alertBanner && (
        <div className="bg-red-950/90 border border-red-500 rounded-lg p-3 text-xs text-red-200 flex items-center justify-between animate-pulse">
          <div className="flex items-center gap-2 font-bold">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{alertBanner}</span>
          </div>
          <button onClick={() => setAlertBanner(null)} className="text-red-300 underline ml-2">
            Dismiss
          </button>
        </div>
      )}

      <div className="bg-[#0B1120] border border-slate-800 rounded-xl p-4 space-y-3">
        <label className="block text-[10px] text-slate-400 uppercase">Phone Label on Map</label>
        <input
          value={deviceLabel}
          onChange={(e) => setDeviceLabel(e.target.value)}
          className="w-full bg-slate-900 border border-slate-700 rounded px-3 py-2 text-xs text-white"
        />
        <div className="flex items-center justify-between text-xs pt-1">
          <span className="text-slate-400">Status:</span>
          <span className={isSensing ? "text-emerald-400 font-bold" : "text-amber-400"}>{statusText}</span>
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={useSimWalk}
            onChange={(e) => setUseSimWalk(e.target.checked)}
            className="accent-cyan-500"
          />
          <span>Simulate GPS Walking Trail (if browser blocks HTTP GPS)</span>
        </label>
      </div>

      <div className="grid grid-cols-2 gap-3 text-xs">
        <div className="bg-[#0B1120] border border-slate-800 rounded-xl p-3">
          <div className="text-[10px] text-slate-400 flex items-center gap-1">
            <MapPin className="w-3 h-3 text-cyan-400" /> LIVE LOCATION
          </div>
          <div className="text-white font-bold mt-1">{coords.lat.toFixed(5)}</div>
          <div className="text-white font-bold">{coords.lon.toFixed(5)}</div>
          <div className="text-[10px] text-cyan-400 mt-1">Speed: {coords.speed.toFixed(1)} m/s</div>
        </div>
        <div className="bg-[#0B1120] border border-slate-800 rounded-xl p-3">
          <div className="text-[10px] text-slate-400 flex items-center gap-1">
            <Activity className="w-3 h-3 text-cyan-400" /> TELEMETRY
          </div>
          <div className="text-white font-bold mt-1">|a|: {accel.mag.toFixed(2)} m/s²</div>
          <div className="text-cyan-400">Peak: {peakHz.toFixed(2)} Hz</div>
          <div className="text-[10px] text-amber-400 mt-1">Risk: {(anomalyScore * 100).toFixed(0)}%</div>
        </div>
      </div>

      <button
        onClick={() => {
          setIsSensing((s) => !s);
          appendLog(!isSensing ? "Started live GPS + accelerometer stream." : "Stopped sensing.");
        }}
        className={`w-full py-4 rounded-xl font-bold text-sm tracking-wider cursor-pointer transition-all ${
          isSensing
            ? "bg-red-600 hover:bg-red-500 text-white"
            : "bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white"
        }`}
      >
        <Radio className="w-4 h-4 inline mr-2" />
        {isSensing ? "STOP LIVE SENSING" : "START LIVE SENSING & TRACE"}
      </button>

      <button
        onClick={triggerShakeSpike}
        className="w-full py-3 rounded-xl font-bold text-xs tracking-wider border border-red-500/60 bg-red-950/40 text-red-300 hover:bg-red-900/50 cursor-pointer"
      >
        <Zap className="w-4 h-4 inline mr-1.5" />
        SIMULATE SEISMIC SPIKE (SEND CRITICAL ALERT)
      </button>

      <div className="bg-[#0B1120] border border-slate-800 rounded-xl p-3 flex-1 overflow-auto max-h-48 text-[10px] text-emerald-400 space-y-1">
        {logs.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
      </div>
      </div>
    </div>
  );
}
