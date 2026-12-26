"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Map, { Layer, Marker, Source, type MapRef } from "react-map-gl/maplibre";
import type { StyleSpecification } from "maplibre-gl";
import {
  Activity,
  AlertTriangle,
  Battery,
  Crosshair,
  MapPin,
  Navigation,
  Radio,
  Send,
  Smartphone,
  Wifi,
  Zap,
} from "lucide-react";
import type { FleetSummary, LivePhone, RegionalCluster, TrailPoint } from "@/lib/command/types";
import { gatewayAuthHeaders, gatewayOrigin } from "@/lib/command/gateway";

const PHONE_PALETTE = [
  "#00E5FF",
  "#10B981",
  "#F59E0B",
  "#EC4899",
  "#A78BFA",
  "#38BDF8",
];

function stageBg(status: string) {
  switch (status) {
    case "CRITICAL":
      return "bg-red-500";
    case "WARNING":
      return "bg-orange-500";
    case "WATCH":
      return "bg-yellow-500";
    default:
      return "bg-emerald-400";
  }
}

function stageBadge(status: string) {
  switch (status) {
    case "CRITICAL":
      return "bg-red-500/20 text-red-400 border-red-500/40";
    case "WARNING":
      return "bg-orange-500/20 text-orange-400 border-orange-500/40";
    case "WATCH":
      return "bg-yellow-500/20 text-yellow-300 border-yellow-500/40";
    default:
      return "bg-emerald-500/20 text-emerald-400 border-emerald-500/40";
  }
}

type Props = {
  phones: LivePhone[];
  trails: Record<string, TrailPoint[]>;
  clusters?: RegionalCluster[];
  fleetSummary?: FleetSummary | null;
  liveEvents: Array<{
    eventId: string;
    status: string;
    latitude?: number;
    longitude?: number;
  }>;
  meshMapStyle: StyleSpecification;
  meshBasemapMode: "offline" | "carto";
  onMapError: (evt: unknown) => void;
  correlationsCount: number;
  onOpenConnectModal: () => void;
  onToggleScaleSim?: (enable: boolean) => void;
  scaleSimBusy?: boolean;
};

export default function MultiPhoneTracker({
  phones,
  trails,
  clusters = [],
  fleetSummary = null,
  liveEvents,
  meshMapStyle,
  meshBasemapMode,
  onMapError,
  correlationsCount,
  onOpenConnectModal,
  onToggleScaleSim,
  scaleSimBusy = false,
}: Props) {
  const mapRef = useRef<MapRef | null>(null);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [followSelected, setFollowSelected] = useState(true);
  const [privacyCoarsen, setPrivacyCoarsen] = useState(false);
  const [cmdStatus, setCmdStatus] = useState<string | null>(null);

  const activePhone = useMemo(() => {
    if (phones.length === 0) return null;
    return phones.find((p) => p.sensorRef === selectedRef) || phones[0];
  }, [phones, selectedRef]);

  const activeTrail = useMemo(() => {
    if (!activePhone) return [];
    return trails[activePhone.sensorRef] || [];
  }, [activePhone, trails]);

  // Smoothly follow selected phone as its GPS coordinates update
  useEffect(() => {
    if (!followSelected || !activePhone || !mapRef.current) return;
    mapRef.current.easeTo({
      center: [activePhone.longitude, activePhone.latitude],
      duration: 850,
    });
  }, [followSelected, activePhone?.latitude, activePhone?.longitude, activePhone?.sensorRef]);

  const trailGeoJson = useMemo(() => {
    const features: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    Object.entries(trails).forEach(([ref, pts], idx) => {
      if (!pts || pts.length < 2) return;
      features.push({
        type: "Feature",
        properties: {
          sensorRef: ref,
          color: PHONE_PALETTE[idx % PHONE_PALETTE.length],
          isSelected: activePhone?.sensorRef === ref ? 1 : 0,
        },
        geometry: {
          type: "LineString",
          coordinates: pts.map((pt) => [pt.lon, pt.lat]),
        },
      });
    });
    return {
      type: "FeatureCollection" as const,
      features,
    };
  }, [trails, activePhone?.sensorRef]);

  const sendCommand = async (targetRef: string, commandType: string) => {
    setCmdStatus(`Sending ${commandType}...`);
    try {
      const res = await fetch(`${gatewayOrigin()}/api/phones/${encodeURIComponent(targetRef)}/command`, {
        method: "POST",
        headers: { ...gatewayAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          commandType,
          payload: { issuedAt: new Date().toISOString() },
        }),
      });
      if (res.ok) {
        setCmdStatus(`Sent ${commandType} to ${targetRef.slice(-8)}`);
      } else {
        setCmdStatus(`Failed (${res.status})`);
      }
    } catch {
      setCmdStatus("Gateway unreachable");
    }
    window.setTimeout(() => setCmdStatus(null), 3000);
  };

  return (
    <div className="flex-1 p-6 grid grid-cols-12 gap-6 overflow-hidden">
      {/* MULTI-PHONE LIVE TRACE MAP */}
      <div className="panel col-span-8 relative shadow-2xl border-cyan-900/50 overflow-hidden">
        <div className="panel-header absolute top-0 w-full z-10 border-b-0 bg-gradient-to-b from-[#0B1120] via-[#0B1120]/85 to-transparent flex justify-between items-center gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-xs tracking-widest text-white/90">
              GLOBAL MAP &amp; LIVE FLEET TRACE
            </span>
            <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono">
              {(fleetSummary?.connectedDevices ?? phones.length).toLocaleString()} CONNECTED
            </span>
            {clusters.length > 0 && (
              <span className="text-[10px] px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 font-mono">
                {clusters.length} CLUSTERS
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {onToggleScaleSim && (
              <button
                disabled={scaleSimBusy}
                onClick={() => onToggleScaleSim(!(fleetSummary && fleetSummary.simulatedUsers > 0))}
                className={`text-[10px] px-2.5 py-1 rounded border font-mono cursor-pointer ${
                  fleetSummary && fleetSummary.simulatedUsers > 0
                    ? "bg-amber-500/20 text-amber-300 border-amber-500/50"
                    : "bg-slate-900/80 text-slate-300 border-slate-700 hover:border-amber-500/40"
                }`}
              >
                {fleetSummary && fleetSummary.simulatedUsers > 0 ? "CLEAR 1M SIM" : "1M SCALE SIM"}
              </button>
            )}
            <button
              onClick={() => setPrivacyCoarsen((v) => !v)}
              className={`text-[10px] px-2 py-1 rounded border font-mono cursor-pointer ${
                privacyCoarsen
                  ? "bg-purple-500/20 text-purple-300 border-purple-500/40"
                  : "bg-slate-800/80 text-slate-400 border-slate-700"
              }`}
            >
              {privacyCoarsen ? "GEOHASH PRIVACY" : "EXACT TRACE"}
            </button>
            {activePhone && (
              <button
                onClick={() => setFollowSelected((v) => !v)}
                className={`text-[10px] px-2.5 py-1 rounded border font-mono cursor-pointer flex items-center gap-1 ${
                  followSelected
                    ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/50"
                    : "bg-slate-800/80 text-slate-400 border-slate-700"
                }`}
              >
                <Crosshair className="w-3 h-3" />
                {followSelected ? "FOLLOWING" : "FREE PAN"}
              </button>
            )}
            <button
              onClick={onOpenConnectModal}
              className="text-[10px] px-2.5 py-1 rounded bg-blue-600/80 hover:bg-blue-500 text-white font-mono cursor-pointer"
            >
              + CONNECT PHONE
            </button>
            <span
              className={`text-[10px] px-2 py-0.5 rounded border font-mono ${
                meshBasemapMode === "carto"
                  ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/40"
                  : "bg-slate-800/80 text-slate-300 border-slate-700"
              }`}
            >
              {meshBasemapMode === "carto" ? "CARTO DARK" : "OFFLINE GRID"}
            </span>
          </div>
        </div>

        <Map
          ref={mapRef}
          initialViewState={{
            longitude: activePhone?.longitude ?? 77.2090,
            latitude: activePhone?.latitude ?? 28.6139,
            zoom: 15,
            pitch: 45,
          }}
          mapStyle={meshMapStyle}
          interactive={true}
          style={{ width: "100%", height: "100%" }}
          onError={onMapError}
        >
          {/* Movement Breadcrumb Trails */}
          <Source id="phone-trails-source" type="geojson" data={trailGeoJson}>
            <Layer
              id="phone-trails-line"
              type="line"
              paint={{
                "line-color": ["get", "color"],
                "line-width": ["case", ["==", ["get", "isSelected"], 1], 4.5, 2.5],
                "line-opacity": 0.9,
              }}
            />
          </Source>

          {/* Verified Anomaly Events */}
          {liveEvents.slice(0, 20).map((evt, i) => (
            <Marker key={`evt-${evt.eventId || i}`} longitude={evt.longitude || 77.2090} latitude={evt.latitude || 28.6139}>
              <div className="relative flex items-center justify-center pointer-events-none">
                <div
                  className={`w-3 h-3 rounded-full opacity-70 ${evt.status === "CRITICAL" ? "bg-red-500" : "bg-cyan-500"}`}
                />
              </div>
            </Marker>
          ))}

          {/* Regional Geohash Cluster Bubbles (10k-1M+ scale) */}
          {clusters.map((c) => {
            const countText =
              c.connectedDevices >= 1000
                ? `${(c.connectedDevices / 1000).toFixed(c.connectedDevices >= 10000 ? 0 : 1)}K`
                : `${c.connectedDevices}`;
            return (
              <Marker
                key={c.clusterId}
                longitude={c.longitude}
                latitude={c.latitude}
                anchor="center"
                onClick={(e) => {
                  e.originalEvent.stopPropagation();
                  setFollowSelected(false);
                  mapRef.current?.easeTo({ center: [c.longitude, c.latitude], zoom: 11, duration: 900 });
                }}
              >
                <div className="flex flex-col items-center cursor-pointer">
                  <div
                    className={`px-2.5 py-1 rounded-full border-2 font-mono text-[10px] font-bold shadow-xl ${
                      c.status === "CRITICAL"
                        ? "bg-red-600/90 border-red-200 text-white animate-pulse"
                        : c.status === "WARNING"
                        ? "bg-orange-500/90 border-orange-200 text-slate-950"
                        : "bg-cyan-500/85 border-cyan-100 text-slate-950"
                    }`}
                  >
                    {countText}
                  </div>
                  <div className="mt-0.5 px-1.5 py-0.2 rounded bg-black/80 text-[9px] font-mono text-slate-200 whitespace-nowrap">
                    {c.cityName}{c.isSimulated ? " [SIM]" : ""}
                  </div>
                </div>
              </Marker>
            );
          })}

          {/* Live Connected Phone Markers */}
          {phones.map((phone, idx) => {
            const isSelected = activePhone?.sensorRef === phone.sensorRef;
            const ringColor = PHONE_PALETTE[idx % PHONE_PALETTE.length];
            const dispLat = privacyCoarsen ? Number(phone.latitude.toFixed(2)) : phone.latitude;
            const dispLon = privacyCoarsen ? Number(phone.longitude.toFixed(2)) : phone.longitude;
            return (
              <Marker
                key={phone.sensorRef}
                longitude={dispLon}
                latitude={dispLat}
                anchor="center"
                onClick={(e) => {
                  e.originalEvent.stopPropagation();
                  setSelectedRef(phone.sensorRef);
                  setFollowSelected(true);
                }}
              >
                <div className="relative flex flex-col items-center cursor-pointer group">
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center border-2 transition-transform ${
                      isSelected ? "scale-125 border-white" : "border-slate-900"
                    } ${stageBg(phone.status)} shadow-lg`}
                    style={{ boxShadow: `0 0 18px ${ringColor}` }}
                  >
                    <Smartphone className="w-4 h-4 text-slate-950" />
                  </div>
                  <div className="absolute inset-0 w-8 h-8 rounded-full animate-ping opacity-35" style={{ backgroundColor: ringColor }} />
                  <div className="mt-1 px-2 py-0.5 rounded bg-[#040914]/90 border border-slate-700 text-[10px] font-mono text-white whitespace-nowrap shadow">
                    {phone.deviceLabel} · {phone.accelMag.toFixed(1)} m/s²
                  </div>
                </div>
              </Marker>
            );
          })}
        </Map>

        {phones.length === 0 && (
          <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-20 bg-[#0B1120]/95 border border-cyan-500/40 rounded-lg px-5 py-3 font-mono text-xs text-center shadow-2xl">
            <div className="text-cyan-300 font-bold mb-1">NO LIVE PHONES STREAMING YET</div>
            <div className="text-slate-400">
              Tap <span className="text-white font-bold">START SENSING</span> in the Android app or click{" "}
              <button onClick={onOpenConnectModal} className="text-cyan-400 underline cursor-pointer">
                + CONNECT PHONE
              </button>{" "}
              to open the Mobile Sensor page on any phone.
            </div>
          </div>
        )}
      </div>

      {/* RIGHT PANEL: CONNECTED PHONES ROSTER & LIVE TELEMETRY INSPECTOR */}
      <div className="panel col-span-4 flex flex-col overflow-hidden bg-[#070d1a]">
        <div className="panel-header border-b border-slate-800 flex justify-between items-center shrink-0">
          <span className="text-xs tracking-widest text-white/90">PHONE FLEET &amp; LIVE STATE</span>
          <span className="text-[10px] text-cyan-400 font-mono">
            CONSENSUS LINKS: {correlationsCount}
          </span>
        </div>

        {/* Connected Phone Roster */}
        <div className="p-3 border-b border-slate-800 max-h-48 overflow-y-auto space-y-2 shrink-0">
          {phones.length === 0 ? (
            <div className="text-xs font-mono text-slate-500 py-4 text-center">
              Waiting for phone heartbeats...
            </div>
          ) : (
            phones.map((p, idx) => {
              const selected = activePhone?.sensorRef === p.sensorRef;
              const trailCount = trails[p.sensorRef]?.length || 0;
              return (
                <button
                  key={p.sensorRef}
                  onClick={() => {
                    setSelectedRef(p.sensorRef);
                    setFollowSelected(true);
                    mapRef.current?.easeTo({ center: [p.longitude, p.latitude], zoom: 16, duration: 700 });
                  }}
                  className={`w-full text-left p-2.5 rounded-lg border font-mono text-xs transition-all cursor-pointer ${
                    selected
                      ? "bg-cyan-950/40 border-cyan-500/70"
                      : "bg-slate-900/50 border-slate-800 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: PHONE_PALETTE[idx % PHONE_PALETTE.length] }}
                      />
                      <span className="text-white font-bold truncate max-w-[150px]">{p.deviceLabel}</span>
                    </div>
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${stageBadge(p.status)}`}>
                      {p.status}
                    </span>
                  </div>
                  <div className="flex justify-between text-[10px] text-slate-400 mt-1.5">
                    <span>{p.sourceType.toUpperCase()} · {trailCount} pts</span>
                    <span>
                      {p.batteryPct !== null && p.batteryPct !== undefined ? `${p.batteryPct}% bat · ` : ""}
                      {p.speedMps.toFixed(1)} m/s
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Selected Phone Deep Live Inspector */}
        {activePhone ? (
          <div className="flex-1 overflow-y-auto p-4 font-mono text-xs space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <div>
                <div className="text-white font-bold text-sm">{activePhone.deviceLabel}</div>
                <div className="text-[10px] text-cyan-400">{activePhone.deviceModel} · {activePhone.sensorRef}</div>
              </div>
              <div className="text-right text-[10px] text-slate-400">
                <div>{new Date(activePhone.lastSeen).toLocaleTimeString()}</div>
                <div className="text-emerald-400">{activePhone.signatureStatus}</div>
              </div>
            </div>

            {/* GPS & Movement */}
            <div className="grid grid-cols-2 gap-2">
              <div className="p-2.5 bg-slate-900/70 rounded border border-slate-800">
                <div className="text-[9px] text-slate-500 flex items-center gap-1">
                  <MapPin className="w-3 h-3 text-cyan-400" /> GPS POSITION
                </div>
                <div className="text-white font-bold mt-1">{activePhone.latitude.toFixed(5)}°</div>
                <div className="text-white font-bold">{activePhone.longitude.toFixed(5)}°</div>
              </div>
              <div className="p-2.5 bg-slate-900/70 rounded border border-slate-800">
                <div className="text-[9px] text-slate-500 flex items-center gap-1">
                  <Navigation className="w-3 h-3 text-cyan-400" /> MOTION &amp; POWER
                </div>
                <div className="text-cyan-300 font-bold mt-1">{activePhone.speedMps.toFixed(2)} m/s</div>
                <div className="text-emerald-400 flex items-center gap-1">
                  <Battery className="w-3 h-3" /> {activePhone.batteryPct ?? "--"}% · {activePhone.peersCount} peers
                </div>
              </div>
            </div>

            {/* Live Sensor Telemetry */}
            <div className="p-3 bg-slate-900/70 rounded border border-slate-800 space-y-2">
              <div className="text-[10px] text-cyan-400 font-bold flex items-center justify-between">
                <span className="flex items-center gap-1"><Activity className="w-3 h-3" /> WHAT IS HAPPENING IN DEVICE</span>
                <span>{activePhone.isSensing ? "SENSING LIVE" : "IDLE"}</span>
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="bg-black/40 p-1.5 rounded">
                  <div className="text-[9px] text-slate-500">ACCEL X</div>
                  <div className="text-cyan-300 font-bold">{activePhone.accelX.toFixed(2)}</div>
                </div>
                <div className="bg-black/40 p-1.5 rounded">
                  <div className="text-[9px] text-slate-500">ACCEL Y</div>
                  <div className="text-purple-300 font-bold">{activePhone.accelY.toFixed(2)}</div>
                </div>
                <div className="bg-black/40 p-1.5 rounded">
                  <div className="text-[9px] text-slate-500">ACCEL Z</div>
                  <div className="text-emerald-300 font-bold">{activePhone.accelZ.toFixed(2)}</div>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1 text-[11px]">
                <div>
                  <span className="text-slate-500 block text-[9px]">|a| MAG</span>
                  <span className="text-white font-bold">{activePhone.accelMag.toFixed(2)} m/s²</span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[9px]">PEAK FREQ</span>
                  <span className="text-cyan-300 font-bold">{activePhone.peakFrequencyHz.toFixed(2)} Hz</span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[9px]">STA/LTA · RISK</span>
                  <span className={activePhone.aiAnomalyScore >= 0.75 ? "text-red-400 font-bold" : "text-amber-300 font-bold"}>
                    {activePhone.staLtaRatio.toFixed(1)}x · {(activePhone.aiAnomalyScore * 100).toFixed(0)}%
                  </span>
                </div>
              </div>
            </div>

            {/* Two-way Command Center Controls */}
            <div className="p-3 bg-slate-900/70 rounded border border-slate-800 space-y-2">
              <div className="text-[10px] text-slate-400 font-bold flex items-center gap-1">
                <Send className="w-3 h-3 text-cyan-400" /> REMOTE DEVICE COMMANDS
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => sendCommand(activePhone.sensorRef, "PING")}
                  className="px-2 py-1.5 rounded bg-cyan-950 border border-cyan-500/40 text-cyan-300 hover:bg-cyan-900 text-[10px] font-bold cursor-pointer flex items-center justify-center gap-1"
                >
                  <Radio className="w-3 h-3" /> PING PHONE
                </button>
                <button
                  onClick={() => sendCommand(activePhone.sensorRef, "EVACUATE")}
                  className="px-2 py-1.5 rounded bg-red-950 border border-red-500/50 text-red-300 hover:bg-red-900 text-[10px] font-bold cursor-pointer flex items-center justify-center gap-1"
                >
                  <AlertTriangle className="w-3 h-3" /> EVACUATE ALERT
                </button>
              </div>
              <button
                onClick={() => sendCommand(activePhone.sensorRef, "DISASTER_MODE_ON")}
                className="w-full px-2 py-1.5 rounded bg-amber-950/60 border border-amber-500/40 text-amber-300 hover:bg-amber-900/60 text-[10px] font-bold cursor-pointer flex items-center justify-center gap-1"
              >
                <Zap className="w-3 h-3" /> BOOST SAMPLING (DISASTER MODE 1.5x)
              </button>
              {cmdStatus && <div className="text-[10px] text-emerald-400 text-center">{cmdStatus}</div>}
            </div>

            {/* Recent Trace Breadcrumbs */}
            <div className="space-y-1.5">
              <div className="text-[10px] text-slate-400 font-bold flex items-center gap-1">
                <Wifi className="w-3 h-3 text-cyan-400" /> RECENT TRACE POINTS ({activeTrail.length})
              </div>
              <div className="space-y-1 max-h-36 overflow-y-auto">
                {activeTrail.slice().reverse().slice(0, 8).map((pt, i) => (
                  <div key={i} className="flex justify-between text-[10px] bg-slate-900/50 px-2 py-1 rounded border border-slate-800/80">
                    <span className="text-slate-400">{new Date(pt.timestamp).toLocaleTimeString()}</span>
                    <span className="text-slate-200">{pt.lat.toFixed(4)}, {pt.lon.toFixed(4)}</span>
                    <span className={pt.status === "CRITICAL" ? "text-red-400 font-bold" : "text-cyan-400"}>
                      {pt.accelMag.toFixed(1)} m/s²
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center p-6 text-center text-xs font-mono text-slate-500">
            Select or connect a phone to inspect live GPS trace, acceleration waveforms, and issue commands.
          </div>
        )}
      </div>
    </div>
  );
}
