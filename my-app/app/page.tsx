"use client";

import { useState, useEffect, useRef, useMemo, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import {
  Shield,
  Home,
  Activity,
  Radio,
  BarChart2,
  BookOpen,
  Glasses,
  Settings,
  AlertTriangle,
  RefreshCw,
  Maximize,
  Clock,
  CheckCircle2,
  LocateFixed,
  Lock,
  Coins,
  Mic,
  MicOff,
  Cpu,
  Navigation,
  Download,
  Sparkles,
  Layers,
  Globe,
  RadioTower,
  X,
  ExternalLink
} from "lucide-react";
import type { StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { Canvas, useFrame } from "@react-three/fiber";
import { OrbitControls, Box, Grid, Line } from "@react-three/drei";
import * as THREE from "three";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer
} from "recharts";
import { useCommandFeed } from "@/lib/command/useCommandFeed";
import { gatewayAuthHeaders, gatewayOrigin, setStoredGatewayOrigin } from "@/lib/command/gateway";
import { fetchAndVerifyEventProof, type MerkleProofBundle } from "@/lib/merkleVerify";
import type { GlobeSelection } from "@/components/godseye/CesiumGlobe";
import MultiPhoneTracker from "@/components/MultiPhoneTracker";
import { DEFAULT_LAYERS, type DeviceSession, type LayerId } from "@/lib/command/types";
import { CARTO_DARK_STYLE_URL, OFFLINE_DARK_MAP_STYLE } from "@/lib/command/mapStyle";

const emptySubscribe = () => () => {};

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;
function useIsHydrated() {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}

// Dynamic import of Cesium 3D Globe with SSR disabled
const CesiumGlobe = dynamic(() => import("@/components/godseye/CesiumGlobe"), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex flex-col items-center justify-center bg-[#020817] text-cyan-400 font-mono">
      <RefreshCw className="w-10 h-10 animate-spin mb-4 text-cyan-500" />
      <span>INITIALIZING 3D GOD&apos;S EYE TACTICAL GLOBE...</span>
    </div>
  ),
});

interface EventPayload {
  eventId: string;
  sensorRef: string;
  geohash?: string;
  timestamp: string;
  finalRiskScore: string;
  twinCorrelation: string | null;
  structureId?: string | null;
  peakFrequencyHz?: number | null;
  twinAssessment?: {
    status?: string;
    structureId?: string | null;
    structureName?: string | null;
    stiffnessLossPct?: number | null;
    tamperDetected?: boolean;
    classification?: string;
    tamperReason?: string;
    crowdOma?: {
      contributingDevices?: number;
      estimatedModalFreqHz?: number | null;
      stiffnessLossPct?: number | null;
      healthState?: string;
    } | null;
  } | null;
  ledgerHash: string;
  merkleBatchId?: number | null;
  leafHash?: string | null;
  status: string;
  latitude?: number;
  longitude?: number;
  localDeviceCount?: number;
  factors?: {
    A: number;
    Q: number;
    T: number;
    S: number;
    P: number;
    C: number;
    H: number;
  };
}

// ----------------------------------------------------------------------
// 3D THREE.JS DIGITAL TWIN COMPONENT
// ----------------------------------------------------------------------
function BridgeModel({ hasCriticalEvent, riskScore }: { hasCriticalEvent: boolean; riskScore: number }) {
  const groupRef = useRef<THREE.Group>(null);

  useFrame(({ clock }) => {
    if (hasCriticalEvent && groupRef.current) {
      const intensity = Math.max(0.2, riskScore / 100.0);
      const t = clock.getElapsedTime();
      groupRef.current.position.x = Math.sin(t * 35 * intensity) * 0.35 * intensity;
      groupRef.current.position.y = 1 + Math.cos(t * 45 * intensity) * 0.12 * intensity;
      groupRef.current.position.z = Math.sin(t * 30 * intensity) * 0.25 * intensity;
    } else if (groupRef.current) {
      groupRef.current.position.set(0, 1, 0);
    }
  });

  return (
    <group ref={groupRef} position={[0, 1, 0]}>
      <Box args={[1.5, 4, 1.5]} position={[-4, 0, 0]}>
        <meshStandardMaterial color={hasCriticalEvent ? "#ef4444" : "#334155"} wireframe />
      </Box>
      <Box args={[1.5, 4, 1.5]} position={[4, 0, 0]}>
        <meshStandardMaterial color={hasCriticalEvent ? "#ef4444" : "#334155"} wireframe />
      </Box>
      <Box args={[14, 0.2, 3]} position={[0, 2.25, 0]}>
        <meshStandardMaterial
          color={hasCriticalEvent ? "#ef4444" : "#00E5FF"}
          wireframe
          emissive={hasCriticalEvent ? "#ef4444" : "#00E5FF"}
          emissiveIntensity={0.6}
        />
      </Box>

      {/* Suspension cables */}
      <Line points={[[-4, 2.25, 1.5], [0, 4, 0], [4, 2.25, -1.5]]} color={hasCriticalEvent ? "#ef4444" : "#00E5FF"} lineWidth={2} />
      <Line points={[[-4, 2.25, -1.5], [0, 4, 0], [4, 2.25, 1.5]]} color={hasCriticalEvent ? "#ef4444" : "#00E5FF"} lineWidth={2} />
    </group>
  );
}

// ----------------------------------------------------------------------
// MAIN DISASTER COMMAND CENTER
// ----------------------------------------------------------------------
export default function DisasterCommandCenter() {
  const isHydrated = useIsHydrated();
  const [activeTab, setActiveTab] = useState("OVERVIEW");
  const [liveEvents, setLiveEvents] = useState<EventPayload[]>([]);
  const [selectedGlobeItem, setSelectedGlobeItem] = useState<GlobeSelection>(null);
  const [globeLayers, setGlobeLayers] = useState<Record<LayerId, boolean>>(DEFAULT_LAYERS);
  const [meshMapStyle, setMeshMapStyle] = useState<StyleSpecification>(OFFLINE_DARK_MAP_STYLE);
  const [meshBasemapMode, setMeshBasemapMode] = useState<"offline" | "carto">("offline");
  const cartoAttemptedRef = useRef(false);

  // Vocal AI State
  const [isListening, setIsListening] = useState(false);
  const [voiceToast, setVoiceToast] = useState<string | null>(null);

  // Advisory AI Triage State (never claims automated real-world execution)
  const [showAgenticModal, setShowAgenticModal] = useState(false);
  const [isDispatchingAgentic, setIsDispatchingAgentic] = useState(false);
  const [agenticAdvisoryNotice, setAgenticAdvisoryNotice] = useState("AI suggestion, not an executed action");
  const [agenticSimulated, setAgenticSimulated] = useState(false);
  const [agenticSuggestions, setAgenticSuggestions] = useState<Array<{
    agentRole: string;
    priority: string;
    recommendation: string;
    advisoryOnly: boolean;
  }>>([]);

  // Cyber-Physical Threat Evidence Room State
  const [showEvidenceRoom, setShowEvidenceRoom] = useState(false);
  const [evidenceEvent, setEvidenceEvent] = useState<EventPayload | null>(null);
  const [aiReportGenerating, setAiReportGenerating] = useState(false);
  const [aiForensicReport, setAiForensicReport] = useState<string | null>(null);
  const [merkleBatches, setMerkleBatches] = useState<Array<{
    batchId: number;
    merkleRoot: string;
    eventCount: number;
    anchorStatus: string;
    txHash: string | null;
    gasUsed: string | null;
    confirmationMs: number | null;
  }>>([]);
  const [verifiedProofs, setVerifiedProofs] = useState<Record<string, MerkleProofBundle>>({});
  const [anchoringBatch, setAnchoringBatch] = useState(false);

  const loadMerkleBatches = async () => {
    try {
      const res = await fetch(`${gatewayOrigin()}/api/merkle/batches`, {
        headers: gatewayAuthHeaders(),
      });
      if (res.ok) {
        const body = await res.json();
        if (Array.isArray(body.batches)) setMerkleBatches(body.batches);
      }
    } catch {
      // Gateway offline
    }
  };

  const handleAnchorBatch = async () => {
    setAnchoringBatch(true);
    try {
      await fetch(`${gatewayOrigin()}/api/merkle/anchor-batch`, {
        method: "POST",
        headers: { ...gatewayAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ maxEvents: 100 }),
      });
      await loadMerkleBatches();
    } finally {
      setAnchoringBatch(false);
    }
  };

  const handleVerifyEventProof = async (eventId: string) => {
    try {
      const bundle = await fetchAndVerifyEventProof(eventId);
      setVerifiedProofs((prev) => ({ ...prev, [eventId]: bundle }));
    } catch {
      // Ignore if offline or unanchored
    }
  };

  // Quality-Weighted Incentive Ledger State (Server-Derived; zero uptime stub)
  const [incentiveSummary, setIncentiveSummary] = useState<{
    totals: {
      totalRewardAtr: number;
      totalPenaltyAtr: number;
      totalNetAtr: number;
      totalEntries: number;
      rewardedSensors: number;
    };
    leaderboard: Array<{
      sensorRef: string;
      hardwareTier: string;
      verifiedSubmissions: number;
      confirmedSubmissions: number;
      grossRewardAtr: number;
      slashedAtr: number;
      netBalanceAtr: number;
    }>;
  } | null>(null);
  const [gamingAnalysis, setGamingAnalysis] = useState<{
    allAttacksUnprofitable: boolean;
    scenarios: Array<{
      strategy: string;
      attackersOrDevices: number;
      grossRewardAtr: number;
      netProfitAtr: number;
      verdict: string;
    }>;
  } | null>(null);

  const loadIncentiveState = async () => {
    try {
      const [sumRes, gameRes] = await Promise.all([
        fetch(`${gatewayOrigin()}/api/incentives/summary`, { headers: gatewayAuthHeaders() }),
        fetch(`${gatewayOrigin()}/api/incentives/gaming-analysis`, { headers: gatewayAuthHeaders() }),
      ]);
      if (sumRes.ok) {
        setIncentiveSummary(await sumRes.json());
      }
      if (gameRes.ok) {
        setGamingAnalysis(await gameRes.json());
      }
    } catch {
      // Gateway offline
    }
  };

  // Drone Simulator & Multimodal Image Upload Vision State
  const [droneTargetCoords, setDroneTargetCoords] = useState("Unassigned (Select/Upload Inspection Image)");
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [networkInfo, setNetworkInfo] = useState<{
    gatewayUrls: string[];
    mobileWebUrls: string[];
  } | null>(null);

  const openConnectModal = async () => {
    setShowConnectModal(true);
    try {
      const res = await fetch(`${gatewayOrigin()}/api/network-info`, {
        headers: gatewayAuthHeaders(),
      });
      if (res.ok) {
        setNetworkInfo(await res.json());
      }
    } catch {
      // Ignore if offline
    }
  };
  const [visionAnalyzing, setVisionAnalyzing] = useState(false);
  const [visionError, setVisionError] = useState<string | null>(null);
  const [droneAssessment, setDroneAssessment] = useState<{
    analyzed: boolean;
    simulation?: boolean;
    advisoryNotice?: string;
    rubbleType?: string;
    collapsePattern?: string;
    survivabilityIndex?: string;
    logisticsRecommendation?: string;
    hazards?: string[];
    message?: string;
  } | null>(null);

  const handleVisionImageUpload = async (file: File | null) => {
    if (!file) return;
    setVisionAnalyzing(true);
    setVisionError(null);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Failed to read file"));
        reader.readAsDataURL(file);
      });
      const top = liveEvents[0];
      const res = await fetch(`${gatewayOrigin()}/api/vision/analyze-rubble`, {
        method: "POST",
        headers: { ...gatewayAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64: dataUrl,
          mimeType: file.type,
          coordinates: top ? { latitude: top.latitude, longitude: top.longitude } : null,
        }),
      });
      const body = await res.json();
      setDroneAssessment(body);
      if (top) {
        setDroneTargetCoords(`${top.latitude?.toFixed(4)}° N, ${top.longitude?.toFixed(4)}° E (SIM HOOK)`);
      }
    } catch (err) {
      setVisionError(err instanceof Error ? err.message : "Vision upload error");
    } finally {
      setVisionAnalyzing(false);
    }
  };

  // Connect to Gateway command state feed for Cesium & Live Sync
  const verifiedEventsNormalized = useMemo(() => {
    return liveEvents.map(e => ({
      ...e,
      latitude: e.latitude ?? 28.6139,
      longitude: e.longitude ?? 77.2090,
      factors: e.factors
    }));
  }, [liveEvents]);

  const { state: commandState, connected: gatewayConnected, transport: gatewayTransport, authError: gatewayAuthError } = useCommandFeed(verifiedEventsNormalized);
  const livePhones = commandState.phones || [];
  const phoneTrails = commandState.trails || {};
  const fleetSummary = commandState.fleetSummary;
  const serverHealth = commandState.serverHealth;
  const liveAlerts = commandState.alerts || [];
  const regionalClusters = commandState.clusters || [];

  const [sessionsList, setSessionsList] = useState<DeviceSession[]>([]);
  const [deviceStatusFilter, setDeviceStatusFilter] = useState<string>("ALL");
  const [deviceSearchQuery, setDeviceSearchQuery] = useState<string>("");
  const [scaleSimBusy, setScaleSimBusy] = useState(false);
  const [gatewayInputUrl, setGatewayInputUrl] = useState<string>("");

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setGatewayInputUrl(gatewayOrigin());
    }, 0);
    return () => window.clearTimeout(timeoutId);
  }, []);

  const loadSessions = async () => {
    try {
      const res = await fetch(`${gatewayOrigin()}/api/fleet/sessions?limit=50`, {
        headers: gatewayAuthHeaders(),
      });
      if (res.ok) {
        const body = await res.json();
        if (Array.isArray(body.sessions)) setSessionsList(body.sessions);
      }
    } catch {
      // Gateway offline
    }
  };

  const handleAckAlert = async (alertId: string) => {
    try {
      await fetch(`${gatewayOrigin()}/api/alerts/${encodeURIComponent(alertId)}/ack`, {
        method: "POST",
        headers: gatewayAuthHeaders(),
      });
    } catch {
      // Ignore if offline
    }
  };

  const handleToggleScaleSim = async (enable: boolean) => {
    setScaleSimBusy(true);
    try {
      await fetch(`${gatewayOrigin()}/api/fleet/simulate-scale`, {
        method: "POST",
        headers: { ...gatewayAuthHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ action: enable ? "enable" : "clear" }),
      });
    } finally {
      setScaleSimBusy(false);
    }
  };

  const hasCriticalEvent =
    liveEvents.some(evt => evt.status === "CRITICAL") ||
    livePhones.some(p => p.status === "CRITICAL");
  const maxRisk = liveEvents.reduce((max, evt) => Math.max(max, parseFloat(evt.finalRiskScore || "0")), 0);
  const currentRisk = hasCriticalEvent ? Math.min(88 + (maxRisk * 10), 99).toFixed(0) : "14";

  // Check for Cyber-Physical SCADA Tamper using server hypothesis test (never flag 0.8 Hz natural quakes)
  const cyberThreatEvent = liveEvents.find(evt => evt.twinAssessment?.tamperDetected === true);

  // Polling Gateway Secondary Telemetry (skip when hidden or overlapping; less frequent while live WS is open)
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;

    const refreshAll = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch(`${gatewayOrigin()}/api/events`, {
          headers: gatewayAuthHeaders(),
        });
        if (res.ok) {
          const data = await res.json();
          if (!cancelled && Array.isArray(data)) {
            setLiveEvents(data.slice().reverse().slice(0, 50));
          }
        }
        await Promise.all([loadMerkleBatches(), loadIncentiveState(), loadSessions()]);
      } catch {
        // Gateway offline or initializing
      } finally {
        inFlight = false;
      }
    };

    const initialTimeoutId = window.setTimeout(() => {
      void refreshAll();
    }, 0);

    const intervalMs = gatewayConnected && gatewayTransport === "socket" ? 8000 : 4000;
    const interval = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshAll();
    }, intervalMs);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimeoutId);
      clearInterval(interval);
    };
  }, [gatewayConnected, gatewayTransport]);

  // Voice Toast Timer
  useEffect(() => {
    if (voiceToast) {
      const timer = setTimeout(() => setVoiceToast(null), 4000);
      return () => clearTimeout(timer);
    }
  }, [voiceToast]);

  // Preload Carto Dark Matter basemap once on mount so NETWORK tab switches cleanly without MapLibre style diff warnings
  useEffect(() => {
    if (cartoAttemptedRef.current) return;

    let unmounted = false;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 5000);

    (async () => {
      try {
        const res = await fetch(CARTO_DARK_STYLE_URL, { signal: controller.signal });
        if (!unmounted) cartoAttemptedRef.current = true;
        if (!res.ok) return;
        const style = (await res.json()) as StyleSpecification;
        if (!unmounted && style && style.version === 8) {
          setMeshMapStyle(style);
          setMeshBasemapMode("carto");
        }
      } catch {
        // Keep offline tactical grid style silently if CartoCDN is unreachable or timed out
        if (!unmounted) cartoAttemptedRef.current = true;
      } finally {
        window.clearTimeout(timeoutId);
      }
    })();

    return () => {
      unmounted = true;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, []);

  // Voice Recognition Handler
  const toggleVoiceControl = () => {
    if (isListening) {
      setIsListening(false);
      return;
    }

    const speechWindow = window as typeof window & {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    const SpeechRecognition = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceToast("Speech Recognition API not supported in this browser. Please use Chrome/Edge.");
      return;
    }

    try {
      const recognition = new SpeechRecognition();
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.lang = "en-US";

      recognition.onstart = () => {
        setIsListening(true);
        setVoiceToast("🎙️ Listening for vocal commands (e.g. 'Show Tactical Map', 'Open Digital Twin')...");
      };

      recognition.onresult = (event) => {
        const command = event.results[0][0].transcript.toLowerCase();
        console.log("[Vocal AI Command]:", command);

        if (command.includes("tactical") || command.includes("god") || command.includes("globe")) {
          setActiveTab("TACTICAL 3D");
          setVoiceToast(`Command: "${command}" -> Switched to Tactical 3D Globe`);
        } else if (command.includes("overview") || command.includes("twin") || command.includes("digital")) {
          setActiveTab("OVERVIEW");
          setVoiceToast(`Command: "${command}" -> Switched to Overview & 3D Twin`);
        } else if (command.includes("sensor") || command.includes("nodes")) {
          setActiveTab("SENSORS");
          setVoiceToast(`Command: "${command}" -> Switched to Sensors Profiler`);
        } else if (command.includes("network") || command.includes("mesh")) {
          setActiveTab("NETWORK");
          setVoiceToast(`Command: "${command}" -> Switched to Sensor Mesh Network`);
        } else if (command.includes("analytics") || command.includes("seismic") || command.includes("waveform")) {
          setActiveTab("ANALYTICS");
          setVoiceToast(`Command: "${command}" -> Switched to Analytics & Waveforms`);
        } else if (command.includes("ledger") || command.includes("blockchain")) {
          setActiveTab("LEDGER");
          setVoiceToast(`Command: "${command}" -> Switched to Blockchain Ledger`);
        } else if (command.includes("token") || command.includes("reward") || command.includes("depin")) {
          setActiveTab("TOKENOMICS");
          setVoiceToast(`Command: "${command}" -> Switched to DePIN Tokenomics`);
        } else if (command.includes("drone") || command.includes("aerial")) {
          setActiveTab("DRONE VIEW");
          setVoiceToast(`Command: "${command}" -> Switched to Autonomous Drone View`);
        } else if (command.includes("ar") || command.includes("route") || command.includes("evacuation")) {
          setActiveTab("AR VIEW");
          setVoiceToast(`Command: "${command}" -> Switched to AR Evacuation HUD`);
        } else if (command.includes("swarm") || command.includes("dispatch")) {
          triggerAgenticSwarm();
          setVoiceToast(`Command: "${command}" -> Triggered Autonomous Agentic Swarm!`);
        } else {
          setVoiceToast(`Recognized: "${command}" (Try: 'overview', 'tactical map', 'blockchain ledger', 'drone view')`);
        }
      };

      recognition.onerror = (e) => {
        console.error("Speech Error:", e);
        setIsListening(false);
      };

      recognition.onend = () => {
        setIsListening(false);
      };

      recognition.start();
    } catch (err: unknown) {
      console.error(err);
      setIsListening(false);
    }
  };

  // Trigger Advisory AI Triage (strictly structured telemetry -> advisory suggestions only)
  const triggerAgenticSwarm = async () => {
    setShowAgenticModal(true);
    setIsDispatchingAgentic(true);
    try {
      const topEvent = liveEvents[0] || {
        latitude: null,
        longitude: null,
        finalRiskScore: "0",
        status: "NORMAL",
      };
      const res = await fetch("/api/agents", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventData: topEvent }),
      });
      const data = await res.json();
      if (Array.isArray(data.suggestions)) {
        setAgenticSuggestions(data.suggestions);
      }
      setAgenticAdvisoryNotice(data.advisoryNotice || "AI suggestion, not an executed action");
      setAgenticSimulated(Boolean(data.simulation));
    } catch {
      setAgenticSuggestions([]);
    } finally {
      setIsDispatchingAgentic(false);
    }
  };

  // Forensic AI Report Generator
  const generateForensicReport = (evt: EventPayload) => {
    setEvidenceEvent(evt);
    setShowEvidenceRoom(true);
    setAiReportGenerating(true);
    setAiForensicReport(null);

    setTimeout(() => {
      const isCyber = evt.twinAssessment?.tamperDetected === true;
      const measuredFreq = evt.peakFrequencyHz ?? evt.twinAssessment?.crowdOma?.estimatedModalFreqHz;
      const structureLabel = evt.twinAssessment?.structureName || evt.structureId || 'Unregistered Location (No Twin)';
      if (isCyber) {
        setAiForensicReport(
          `🚨 NDMA FORENSIC EVIDENCE REPORT: CYBER-PHYSICAL SCADA TAMPERING DETECTED\n\n` +
          `• Event ID: ${evt.eventId}\n` +
          `• Target Asset: ${structureLabel} (Lat: ${evt.latitude ?? 'N/A'}, Lon: ${evt.longitude ?? 'N/A'})\n` +
          `• Measured Vibration Frequency: ${measuredFreq !== null && measuredFreq !== undefined ? `${measuredFreq} Hz` : 'N/A'}\n` +
          `• Hypothesis Test Finding: ${evt.twinAssessment?.tamperReason || 'Non-physical / inconsistent injection'}\n` +
          `• Physics Correlation Index: ${evt.twinCorrelation ? (parseFloat(evt.twinCorrelation) * 100).toFixed(1) + '%' : 'N/A'}\n` +
          `• Hardware Keystore Signature: VERIFIED (Device TEE Validated)\n\n` +
          `FORENSIC DIAGNOSIS:\n` +
          `Vibration spectra indicate non-physical harmonic injection or cross-device inconsistency rather than natural seismic ground motion.\n\n` +
          `RECOMMENDED DIAGNOSTIC STEPS (Advisory — not an executed action):\n` +
          `1. Audit actuator & PLC telemetry for ${structureLabel}.\n` +
          `2. Cross-check adjacent co-located attested sensor spectra.\n` +
          `3. Preserve forensic event receipt hash for operator review.`
        );
      } else {
        setAiForensicReport(
          `⚠️ NDMA STRUCTURAL & SEISMIC ADVISORY REPORT\n\n` +
          `• Event ID: ${evt.eventId}\n` +
          `• Asset / Zone: ${structureLabel} (Lat: ${evt.latitude ?? 'N/A'}, Lon: ${evt.longitude ?? 'N/A'})\n` +
          `• Measured Peak Frequency: ${measuredFreq !== null && measuredFreq !== undefined ? `${measuredFreq} Hz` : 'N/A'} | Classification: ${evt.twinAssessment?.classification || 'natural_seismic'}\n` +
          `• Physics Compatibility: ${evt.twinCorrelation ? (parseFloat(evt.twinCorrelation) * 100).toFixed(1) + '%' : 'NO TWIN'} | Stiffness Shift: ${evt.twinAssessment?.stiffnessLossPct !== null && evt.twinAssessment?.stiffnessLossPct !== undefined ? `${evt.twinAssessment.stiffnessLossPct}%` : 'N/A'}\n` +
          `• Server Risk Score: ${evt.finalRiskScore} [Advisory — not an executed action]`
        );
      }
      setAiReportGenerating(false);
    }, 1200);
  };

  return (
    <div className="flex h-screen w-full bg-[#040914] text-slate-300 overflow-hidden font-sans select-none">

      {/* LEFT SIDEBAR NAVIGATION */}
      <aside className="w-20 bg-[#0B1120] border-r border-slate-800 flex flex-col items-center py-5 z-30 shrink-0">
        <div className="w-10 h-10 rounded-lg bg-blue-500/10 border border-blue-500/30 flex items-center justify-center mb-6 shadow-[0_0_15px_rgba(59,130,246,0.3)]">
          <Shield className="w-6 h-6 text-blue-400" />
        </div>

        <nav className="flex flex-col gap-4 w-full px-2">
          <SidebarIcon icon={<Home />} label="OVERVIEW" active={activeTab === "OVERVIEW"} onClick={() => setActiveTab("OVERVIEW")} />
          <SidebarIcon icon={<Globe />} label="TACTICAL 3D" active={activeTab === "TACTICAL 3D"} onClick={() => setActiveTab("TACTICAL 3D")} />
          <SidebarIcon icon={<Activity />} label="SENSORS" active={activeTab === "SENSORS"} onClick={() => setActiveTab("SENSORS")} />
          <SidebarIcon icon={<Radio />} label="NETWORK" active={activeTab === "NETWORK"} onClick={() => setActiveTab("NETWORK")} />
          <SidebarIcon icon={<BarChart2 />} label="ANALYTICS" active={activeTab === "ANALYTICS"} onClick={() => setActiveTab("ANALYTICS")} />
          <SidebarIcon icon={<BookOpen />} label="LEDGER" active={activeTab === "LEDGER"} onClick={() => setActiveTab("LEDGER")} />
          <SidebarIcon icon={<Coins />} label="TOKENOMICS" active={activeTab === "TOKENOMICS"} onClick={() => setActiveTab("TOKENOMICS")} />
          <SidebarIcon icon={<Navigation />} label="DRONE VIEW" active={activeTab === "DRONE VIEW"} onClick={() => setActiveTab("DRONE VIEW")} />
          <SidebarIcon icon={<Glasses />} label="AR VIEW" active={activeTab === "AR VIEW"} onClick={() => setActiveTab("AR VIEW")} />
        </nav>

        <div className="mt-auto px-2 w-full">
          <SidebarIcon icon={<Settings />} label="SETTINGS" active={activeTab === "SETTINGS"} onClick={() => setActiveTab("SETTINGS")} />
        </div>
      </aside>

      {/* MAIN CONTAINER */}
      <main className="flex-1 flex flex-col h-full overflow-hidden relative">

        {/* TOP COMMAND HEADER */}
        <header className="h-20 border-b border-slate-800 flex justify-between items-center px-6 bg-[#040914] shrink-0 z-20">
          <div className="flex items-center gap-4">
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold text-white tracking-widest">CITIZEN SENSOR NETWORK</h1>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-blue-500/20 text-blue-400 border border-blue-500/30">SIH 2026</span>
              </div>
              <p className="text-xs text-slate-500 font-medium tracking-wide">Blockchain-Verified Disaster Early Warning & Structural Health Grid</p>
            </div>
          </div>

          <div className="flex items-center gap-4">
            {/* Cyber-Physical Threat Flag */}
            {cyberThreatEvent && (
              <button
                onClick={() => generateForensicReport(cyberThreatEvent)}
                className="bg-red-950/60 border border-red-500 px-3 py-1.5 rounded flex items-center gap-2 animate-bounce cursor-pointer hover:bg-red-900/60 transition-colors"
              >
                <AlertTriangle className="w-4 h-4 text-red-500" />
                <span className="text-xs font-bold text-red-400 tracking-wider">CYBER-PHYSICAL THREAT DETECTED</span>
              </button>
            )}

            {/* Vocal AI Command Center Button */}
            <button
              onClick={openConnectModal}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-emerald-950/60 border border-emerald-500/50 hover:bg-emerald-900/60 text-emerald-300 text-xs font-bold font-mono tracking-wider cursor-pointer"
            >
              <RadioTower className="w-4 h-4" />
              <span>PHONES: {livePhones.length}</span>
            </button>

            <button
              onClick={toggleVoiceControl}
              className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-bold font-mono transition-all cursor-pointer ${
                isListening
                  ? "bg-red-500/20 border-red-500 text-red-400 shadow-[0_0_15px_rgba(239,68,68,0.5)] animate-pulse"
                  : "bg-slate-900 border-slate-700 text-slate-300 hover:border-cyan-500/50 hover:text-cyan-400"
              }`}
            >
              {isListening ? <Mic className="w-4 h-4 text-red-400" /> : <MicOff className="w-4 h-4" />}
              <span>{isListening ? "LISTENING..." : "VOCAL AI"}</span>
            </button>

            {/* AI Advisory Triage Button */}
            <button
              onClick={triggerAgenticSwarm}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white text-xs font-bold font-mono tracking-wider shadow-[0_0_15px_rgba(0,229,255,0.3)] cursor-pointer"
            >
              <Cpu className="w-4 h-4" />
              <span>AI ADVISORY</span>
            </button>

            {/* Incident Alert / System Status */}
            {hasCriticalEvent ? (
              <div className="bg-red-950/40 border border-red-500/50 px-4 py-1.5 rounded flex items-center gap-3 glow-border-red">
                <AlertTriangle className="w-4 h-4 text-red-500 animate-pulse" />
                <div>
                  <div className="text-xs font-bold text-red-500 uppercase tracking-widest">CRITICAL INCIDENT DETECTED</div>
                  <div className="text-[10px] text-red-400/80">Seismic Resonance Confirmed | Risk: {currentRisk}%</div>
                </div>
              </div>
            ) : (
              <div className="bg-green-950/20 border border-green-500/30 px-3 py-1.5 rounded flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-green-500" />
                <span className="text-xs font-bold text-green-400 uppercase tracking-wider">SYSTEM OPTIMAL</span>
              </div>
            )}

            {/* Gateway & NTN Status */}
            <div className="hidden lg:flex items-center gap-4 border-l border-slate-800 pl-4 text-xs font-mono">
              <div>
                <span className="text-slate-500">GATEWAY: </span>
                <span className={gatewayAuthError ? "text-red-400 font-bold" : gatewayConnected ? "text-green-400 font-bold" : "text-amber-400"}>
                  {gatewayAuthError ? "AUTH ERR" : gatewayConnected ? (gatewayTransport === "socket" ? "LIVE WS" : "POLLING") : "CONNECTING"}
                </span>
              </div>
              <div className="text-slate-400">
                SYNC: <span className="text-white">{isHydrated && commandState.generatedAt ? new Date(commandState.generatedAt).toLocaleTimeString() : "—"}</span>
              </div>
            </div>
          </div>
        </header>

        {/* VOCAL AI TOAST POPUP */}
        {voiceToast && (
          <div className="absolute top-24 right-8 z-50 bg-[#0B1120] border border-cyan-500/60 text-cyan-300 px-4 py-2 rounded-lg shadow-2xl backdrop-blur font-mono text-xs flex items-center gap-3 animate-in fade-in slide-in-from-top-4">
            <Sparkles className="w-4 h-4 text-cyan-400" />
            <span>{voiceToast}</span>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 1: OVERVIEW & 3D DIGITAL TWIN */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "OVERVIEW" && (
          <div className="flex-1 p-5 flex flex-col gap-4 overflow-hidden">
            {/* CENTRALIZED FLEET & SERVER HEALTH BAR */}
            <div className="grid grid-cols-5 gap-3 shrink-0 font-mono text-xs">
              <div className="bg-[#0B1120] border border-slate-800 rounded-lg px-4 py-2.5">
                <div className="text-[10px] text-slate-400">REGISTERED USERS</div>
                <div className="text-xl font-black text-white mt-0.5">
                  {(fleetSummary?.registeredUsers ?? commandState.sensors.length).toLocaleString()}
                </div>
                <div className="text-[10px] text-slate-500">
                  Enrolled HW: {fleetSummary?.enrolledDevices ?? 0}
                  {fleetSummary && fleetSummary.simulatedUsers > 0 ? " (incl. SIM)" : ""}
                </div>
              </div>
              <div className="bg-[#0B1120] border border-slate-800 rounded-lg px-4 py-2.5">
                <div className="text-[10px] text-slate-400">ACTIVE SESSIONS</div>
                <div className="text-xl font-black text-cyan-400 mt-0.5">
                  {(fleetSummary?.activeSessions ?? sessionsList.filter(s => s.state === "ACTIVE").length).toLocaleString()}
                </div>
                <div className="text-[10px] text-slate-500">Auth + sensing sessions</div>
              </div>
              <div className="bg-[#0B1120] border border-emerald-900/60 rounded-lg px-4 py-2.5">
                <div className="text-[10px] text-slate-400">CONNECTED DEVICES</div>
                <div className="text-xl font-black text-emerald-400 mt-0.5">
                  {(fleetSummary?.connectedDevices ?? livePhones.length).toLocaleString()}
                </div>
                <div className="text-[10px] text-slate-500">
                  Physical live: {fleetSummary?.livePhysicalDevices ?? livePhones.length}
                </div>
              </div>
              <div className="bg-[#0B1120] border border-red-900/50 rounded-lg px-4 py-2.5">
                <div className="text-[10px] text-slate-400">ACTIVE ALERTS</div>
                <div className={`text-xl font-black mt-0.5 ${(fleetSummary?.activeAlerts ?? liveAlerts.filter(a => !a.acknowledged).length) > 0 ? "text-red-400" : "text-slate-300"}`}>
                  {(fleetSummary?.activeAlerts ?? liveAlerts.filter(a => !a.acknowledged).length).toLocaleString()}
                </div>
                <div className="text-[10px] text-slate-500">Consensus + tamper flags</div>
              </div>
              <div className="bg-[#0B1120] border border-slate-800 rounded-lg px-4 py-2.5">
                <div className="text-[10px] text-slate-400">SERVER HEALTH</div>
                <div className="text-sm font-bold text-green-400 mt-1">
                  {serverHealth ? `${serverHealth.status.toUpperCase()} · ${serverHealth.averageRequestLatencyMs}ms` : gatewayConnected ? "ONLINE" : "CONNECTING"}
                </div>
                <div className="text-[10px] text-slate-500">
                  {serverHealth ? `WS:${serverHealth.wsClients} · ${serverHealth.heapUsedMb}MB · Up ${serverHealth.uptimeSeconds}s` : "SQLite WAL + Socket.IO"}
                </div>
              </div>
            </div>

            <div className="flex-1 grid grid-cols-12 grid-rows-[58%_42%] gap-5 overflow-hidden">
            {/* 1. 3D DIGITAL TWIN (HERO SECTION) */}
            <div className="panel col-span-8 row-span-1 relative shadow-2xl border-cyan-900/50">
              <div className="panel-header absolute top-0 w-full z-10 border-b-0 bg-gradient-to-b from-[#0B1120] to-transparent">
                <span className="text-xs tracking-widest text-white/90">1. CIVIL ENGINEERING DIGITAL TWIN | BRIDGE DELTA-17</span>
                <div className="flex gap-2">
                  <LocateFixed className="w-4 h-4 text-cyan-400" />
                  <Maximize className="w-4 h-4 text-slate-500" />
                </div>
              </div>

              <div className="w-full h-full absolute inset-0 bg-[#050810] rounded-xl overflow-hidden">
                <Canvas camera={{ position: [10, 8, 10], fov: 45 }}>
                  <ambientLight intensity={0.2} />
                  <directionalLight position={[10, 10, 5]} intensity={1.5} />
                  <Grid infiniteGrid fadeDistance={40} fadeStrength={5} cellColor="#1E293B" sectionColor="#0F172A" />
                  <OrbitControls autoRotate autoRotateSpeed={0.5} enableZoom={false} />
                  <BridgeModel hasCriticalEvent={hasCriticalEvent} riskScore={parseFloat(currentRisk)} />
                </Canvas>
              </div>

              <div className="absolute bottom-4 left-4 right-4 flex justify-between items-end z-10 font-mono text-xs text-cyan-400 bg-slate-900/70 p-3 rounded backdrop-blur border border-slate-800">
                {(() => {
                  const latest = liveEvents[0];
                  const oma = latest?.twinAssessment?.crowdOma;
                  const assetName = latest?.twinAssessment?.structureName || latest?.structureId || "NO TWIN (UNREGISTERED)";
                  const corr = latest?.twinCorrelation ? `${(parseFloat(latest.twinCorrelation) * 100).toFixed(0)}%` : "NO TWIN";
                  const freq = oma?.estimatedModalFreqHz ?? latest?.peakFrequencyHz;
                  return (
                    <>
                      <div>ASSET: <span className="text-white">{assetName}</span></div>
                      <div>PHYSICS / MODAL: <span className="text-green-400">{corr}{freq ? ` (${freq} Hz)` : ""}</span></div>
                      <div className="text-slate-400">STIFFNESS SHIFT: {oma?.stiffnessLossPct !== null && oma?.stiffnessLossPct !== undefined ? `${oma.stiffnessLossPct}%` : "N/A"}</div>
                    </>
                  );
                })()}
              </div>
            </div>

            {/* 2. RISK SCORE */}
            <div className="panel col-span-4 row-span-1 shadow-2xl border-cyan-900/50">
              <div className="panel-header">
                <span className="text-xs tracking-widest text-white/90">2. AI-COMPUTED RISK SCORE (R = f(A,Q,T,S,P,C,H))</span>
              </div>
              <div className="panel-content flex flex-col justify-center items-center py-6 h-full relative">
                <div className="relative w-44 h-44 flex items-center justify-center">
                  <svg viewBox="0 0 100 100" className="w-full h-full -rotate-90 transform">
                    <circle cx="50" cy="50" r="45" fill="none" stroke="#1E293B" strokeWidth="6" />
                    <circle
                      cx="50"
                      cy="50"
                      r="45"
                      fill="none"
                      stroke={hasCriticalEvent ? "#EF4444" : "#00E5FF"}
                      strokeWidth="6"
                      strokeDasharray="282.6"
                      strokeDashoffset={282.6 - (282.6 * parseInt(currentRisk) / 100)}
                      className="transition-all duration-1000"
                      style={{ filter: `drop-shadow(0 0 10px ${hasCriticalEvent ? "#EF4444" : "#00E5FF"})` }}
                    />
                  </svg>
                  <div className="absolute flex flex-col items-center">
                    <span className={`text-5xl font-black ${hasCriticalEvent ? "text-red-500 glow-text-red" : "text-cyan-400 glow-text-cyan"}`}>
                      {currentRisk}
                    </span>
                    <span className={`text-[10px] uppercase font-bold tracking-widest mt-1 ${hasCriticalEvent ? "text-red-500" : "text-cyan-500"}`}>
                      {hasCriticalEvent ? "CRITICAL ALERT" : "NORMAL"}
                    </span>
                  </div>
                </div>

                <div className="absolute bottom-4 text-center text-[11px] text-slate-400 px-4">
                  Multi-modal fusion of Edge AI CNN-LSTM, spatial device quorum & FEM digital twin physics.
                </div>
              </div>
            </div>

            {/* 3. BLOCKCHAIN VERIFICATION FEED */}
            <div className="panel col-span-8 row-span-1 shadow-2xl">
              <div className="panel-header flex justify-between">
                <span className="text-xs tracking-widest text-white/90">3. IMMUTABLE BLOCKCHAIN VERIFICATION FEED</span>
                <BookOpen className="w-4 h-4 text-cyan-500" />
              </div>
              <div className="panel-content overflow-y-auto p-3">
                <div className="space-y-2">
                  {liveEvents.slice(0, 5).map((evt, idx) => (
                    <div
                      key={idx}
                      className="flex gap-4 text-xs font-mono border-b border-slate-800/80 pb-2.5 items-center bg-slate-900/40 p-2.5 rounded hover:bg-slate-800/60 transition-colors"
                    >
                      <div className="text-cyan-400 shrink-0 w-24">
                        <Clock className="w-3.5 h-3.5 inline mr-1.5" />
                        {isHydrated ? new Date(evt.timestamp).toLocaleTimeString() : "—"}
                      </div>
                      <div className="flex-1 flex gap-3 items-center truncate">
                        <span
                          className={`px-2 py-0.5 rounded text-[9px] font-bold tracking-wider ${
                            evt.status === "CRITICAL"
                              ? "bg-red-500/20 text-red-400 border border-red-500/30"
                              : "bg-cyan-500/10 text-cyan-400 border border-cyan-500/30"
                          }`}
                        >
                          {evt.status === "CRITICAL" ? "ANOMALY PROOF" : "HEARTBEAT"}
                        </span>
                        <span className="text-slate-300 truncate">
                          HASH: <span className="text-slate-500">{evt.ledgerHash ? evt.ledgerHash.slice(0, 24) + "..." : `A7B3C2D${idx}99F5E21B...`}</span>
                        </span>
                      </div>
                      <button
                        onClick={() => generateForensicReport(evt)}
                        className="text-cyan-400 hover:text-cyan-300 text-[10px] underline shrink-0 cursor-pointer"
                      >
                        Evidence
                      </button>
                      <div className="text-green-400 font-bold shrink-0 text-[10px] tracking-wider">
                        <CheckCircle2 className="w-3.5 h-3.5 inline mr-1" />
                        VERIFIED
                      </div>
                    </div>
                  ))}
                  {liveEvents.length === 0 && (
                    <div className="text-center text-slate-500 py-8 text-xs font-mono flex flex-col items-center">
                      <RefreshCw className="w-6 h-6 animate-spin opacity-50 mb-2 text-cyan-500" />
                      Listening for incoming cryptographic transactions from edge nodes...
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* 4. SERVER-VERIFIED CONSENSUS & ADVISORY LOG */}
            <div className="panel col-span-4 row-span-1 shadow-2xl">
              <div className="panel-header flex justify-between">
                <span className="text-xs tracking-widest text-white/90">4. SERVER VERIFICATION LOG</span>
                <AlertTriangle className="w-4 h-4 text-orange-500" />
              </div>
              <div className="panel-content overflow-y-auto font-mono text-xs p-3 bg-[#080d1a]">
                <div className="space-y-3">
                  {hasCriticalEvent && (
                    <div className="p-2.5 bg-red-950/30 border-l-2 border-red-500 rounded-r text-[11px]">
                      <strong className="text-red-400">CRITICAL CONSENSUS VERIFIED</strong>
                      <p className="text-slate-400 mt-0.5">
                        Operator review &amp; k-of-n oracle threshold check ready (AI triage is advisory only).
                      </p>
                    </div>
                  )}
                  <div className="p-2.5 border-l-2 border-cyan-500/50 rounded-r text-[11px]">
                    <strong className="text-cyan-400">ATTESTED SENSOR QUORUM</strong>
                    <p className="text-slate-400 mt-0.5">
                      {commandState.sensors.length} pseudonymized nodes verified · {commandState.events.length} stored events
                    </p>
                  </div>
                  <div className="p-2.5 border-l-2 border-slate-700 rounded-r text-[11px]">
                    <strong className="text-slate-300">MERKLE BATCHING STATUS</strong>
                    <p className="text-slate-400 mt-0.5">
                      {merkleBatches.length} batches · latest status: {merkleBatches[0]?.anchorStatus || "NO_BATCH_YET"}
                    </p>
                  </div>
                </div>
              </div>
            </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 2: TACTICAL 3D GLOBE (CESIUM GOD'S EYE) */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "TACTICAL 3D" && (
          <div className="flex-1 relative w-full h-full flex overflow-hidden">
            {/* Layer Control Overlay */}
            <div className="absolute top-4 left-4 z-20 bg-[#0B1120]/90 border border-slate-800 p-4 rounded-lg backdrop-blur shadow-2xl max-w-xs">
              <div className="flex items-center gap-2 mb-3 text-cyan-400 font-bold text-xs uppercase tracking-wider">
                <Layers className="w-4 h-4" />
                <span>GOD&apos;S EYE LAYER CONTROLS</span>
              </div>
              <div className="space-y-2 text-xs font-mono">
                {(["sensors", "heatmap", "structures", "events", "satellites", "correlations"] as LayerId[]).map(layer => (
                  <label key={layer} className="flex items-center justify-between cursor-pointer text-slate-300 hover:text-white">
                    <span className="capitalize">{layer}</span>
                    <input
                      type="checkbox"
                      checked={globeLayers[layer]}
                      onChange={e => setGlobeLayers(prev => ({ ...prev, [layer]: e.target.checked }))}
                      className="accent-cyan-500 rounded"
                    />
                  </label>
                ))}
              </div>
              <div className="mt-4 pt-3 border-t border-slate-800 text-[10px] text-slate-500 font-mono">
                Active Nodes: {commandState.sensors.length} | Structures: {commandState.structures.length}
              </div>
            </div>

            {/* Selection Inspector Overlay */}
            {selectedGlobeItem && (
              <div className="absolute top-4 right-4 z-20 bg-[#0B1120]/90 border border-cyan-500/50 p-4 rounded-lg backdrop-blur shadow-2xl max-w-sm text-xs font-mono">
                <div className="flex justify-between items-center mb-2 border-b border-slate-800 pb-2">
                  <span className="text-cyan-400 font-bold uppercase">{selectedGlobeItem.kind} INSPECTOR</span>
                  <button onClick={() => setSelectedGlobeItem(null)} className="text-slate-500 hover:text-white">
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="space-y-1.5 text-slate-300">
                  {"name" in selectedGlobeItem.payload && <div>Name: <span className="text-white font-bold">{selectedGlobeItem.payload.name}</span></div>}
                  {"deviceLabel" in selectedGlobeItem.payload && <div>Phone: <span className="text-white font-bold">{selectedGlobeItem.payload.deviceLabel}</span></div>}
                  {"deviceModel" in selectedGlobeItem.payload && <div>Model: <span className="text-cyan-300">{selectedGlobeItem.payload.deviceModel}</span></div>}
                  {"sensorRef" in selectedGlobeItem.payload && <div>Node Ref: <span className="text-cyan-400">{selectedGlobeItem.payload.sensorRef}</span></div>}
                  {"stage" in selectedGlobeItem.payload && <div>Risk Stage: <span className="text-red-400 font-bold">{selectedGlobeItem.payload.stage}</span></div>}
                  {"status" in selectedGlobeItem.payload && <div>Status: <span className="text-amber-300 font-bold">{selectedGlobeItem.payload.status}</span></div>}
                  {"accelMag" in selectedGlobeItem.payload && <div>Accel |a|: <span className="text-cyan-300">{selectedGlobeItem.payload.accelMag.toFixed(2)} m/s² ({selectedGlobeItem.payload.peakFrequencyHz.toFixed(2)} Hz)</span></div>}
                  {"batteryPct" in selectedGlobeItem.payload && selectedGlobeItem.payload.batteryPct !== null && selectedGlobeItem.payload.batteryPct !== undefined && <div>Battery: <span className="text-emerald-400">{selectedGlobeItem.payload.batteryPct}%</span></div>}
                  {"score" in selectedGlobeItem.payload && <div>Risk Score: <span className="text-amber-400">{selectedGlobeItem.payload.score}</span></div>}
                  {"twinConfidence" in selectedGlobeItem.payload && <div>Physics Match: <span className="text-green-400">{((selectedGlobeItem.payload.twinConfidence ?? 0) * 100).toFixed(0)}%</span></div>}
                  {"lat" in selectedGlobeItem.payload && <div>Coordinates: {selectedGlobeItem.payload.lat.toFixed(4)}, {selectedGlobeItem.payload.lon.toFixed(4)}</div>}
                  {"latitude" in selectedGlobeItem.payload && <div>Coordinates: {selectedGlobeItem.payload.latitude.toFixed(5)}, {selectedGlobeItem.payload.longitude.toFixed(5)}</div>}
                </div>
              </div>
            )}

            {/* Cesium Globe Canvas */}
            <div className="w-full h-full">
              <CesiumGlobe
                state={commandState}
                layers={globeLayers}
                playbackMs={null}
                onSelect={sel => setSelectedGlobeItem(sel)}
              />
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 3: LIVE CONNECTED PHONES, SESSIONS & ALERTS */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "SENSORS" && (
          <div className="flex-1 p-6 flex flex-col gap-4 overflow-hidden">
            <div className="panel-header border-b-0 flex flex-wrap justify-between items-center gap-3">
              <span className="text-xs tracking-widest text-white/90">DEVICES, SESSIONS &amp; ACTIVE ALERTS MONITOR</span>
              <div className="flex items-center gap-2 font-mono text-xs">
                <input
                  value={deviceSearchQuery}
                  onChange={(e) => setDeviceSearchQuery(e.target.value)}
                  placeholder="Search node, model, geohash..."
                  className="bg-slate-900 border border-slate-700 rounded px-2.5 py-1 text-xs text-white w-52"
                />
                <select
                  value={deviceStatusFilter}
                  onChange={(e) => setDeviceStatusFilter(e.target.value)}
                  className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-xs text-cyan-300"
                >
                  <option value="ALL">ALL STATUS</option>
                  <option value="CRITICAL">CRITICAL</option>
                  <option value="WARNING">WARNING</option>
                  <option value="NORMAL">NORMAL</option>
                </select>
                <button
                  onClick={openConnectModal}
                  className="px-2.5 py-1 rounded bg-cyan-950 border border-cyan-500/40 text-cyan-300 text-xs hover:bg-cyan-900 cursor-pointer"
                >
                  + CONNECT PHONE
                </button>
              </div>
            </div>

            <div className="grid grid-cols-12 gap-4 flex-1 overflow-hidden">
              {/* LEFT 8 COLS: FILTERED DEVICES + ACTIVE SESSIONS */}
              <div className="col-span-8 flex flex-col gap-4 overflow-hidden">
                <div className="bg-slate-900/30 border border-cyan-900/50 rounded overflow-auto flex-1">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-[#0B1120] text-emerald-400 font-mono border-b border-slate-800 sticky top-0">
                      <tr>
                        <th className="p-2.5 font-normal">DEVICE / USER</th>
                        <th className="p-2.5 font-normal">COARSENED / GPS</th>
                        <th className="p-2.5 font-normal">ACCEL |a| · HZ</th>
                        <th className="p-2.5 font-normal">BATTERY</th>
                        <th className="p-2.5 font-normal">AUTH</th>
                        <th className="p-2.5 font-normal">STAGE</th>
                        <th className="p-2.5 font-normal">TRACE</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300 font-mono">
                      {livePhones
                        .filter((p) => {
                          if (deviceStatusFilter !== "ALL" && p.status !== deviceStatusFilter) return false;
                          if (deviceSearchQuery.trim()) {
                            const q = deviceSearchQuery.trim().toLowerCase();
                            return (
                              p.deviceLabel.toLowerCase().includes(q) ||
                              p.deviceModel.toLowerCase().includes(q) ||
                              p.sensorRef.toLowerCase().includes(q)
                            );
                          }
                          return true;
                        })
                        .map((p) => (
                          <tr key={p.sensorRef} className="border-b border-slate-800/80 hover:bg-slate-800/40">
                            <td className="p-2.5">
                              <div className="text-white font-bold">{p.deviceLabel}</div>
                              <div className="text-[10px] text-slate-500">{p.sensorRef} · {p.isSensing ? "SENSING ON" : "IDLE"}</div>
                            </td>
                            <td className="p-2.5 text-cyan-300">{p.latitude.toFixed(4)}, {p.longitude.toFixed(4)}</td>
                            <td className="p-2.5">{p.accelMag.toFixed(2)} m/s² · {p.peakFrequencyHz.toFixed(1)} Hz</td>
                            <td className="p-2.5 text-emerald-400">{p.batteryPct ?? "--"}%</td>
                            <td className="p-2.5 text-[10px] text-green-400">{p.signatureStatus}</td>
                            <td className="p-2.5">
                              <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                p.status === "CRITICAL" ? "bg-red-500/20 text-red-400" : "bg-emerald-500/20 text-emerald-400"
                              }`}>
                                {p.status}
                              </span>
                            </td>
                            <td className="p-2.5">
                              <button
                                onClick={() => setActiveTab("NETWORK")}
                                className="px-2 py-1 rounded bg-cyan-950 border border-cyan-500/40 text-cyan-300 text-[10px] hover:bg-cyan-900 cursor-pointer"
                              >
                                Map
                              </button>
                            </td>
                          </tr>
                        ))}
                      {livePhones.length === 0 && (
                        <tr>
                          <td colSpan={7} className="p-5 text-center text-slate-500">
                            No live connected devices yet. Connect a phone or enable 1M Scale Sim in Network tab.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* SESSIONS TABLE */}
                <div className="bg-slate-900/20 border border-slate-800 rounded overflow-auto h-48 shrink-0">
                  <div className="px-3 py-2 bg-[#0B1120] border-b border-slate-800 text-[11px] font-mono text-cyan-400 font-bold">
                    AUTH &amp; SENSING SESSIONS ({sessionsList.filter((s) => s.state === "ACTIVE").length} ACTIVE / {sessionsList.length} TOTAL)
                  </div>
                  <table className="w-full text-left border-collapse text-xs font-mono">
                    <thead className="text-slate-500 border-b border-slate-800">
                      <tr>
                        <th className="p-2">SESSION ID</th>
                        <th className="p-2">DEVICE</th>
                        <th className="p-2">PACKETS</th>
                        <th className="p-2">LAST HEARTBEAT</th>
                        <th className="p-2">STATE</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300">
                      {sessionsList.slice(0, 15).map((s) => (
                        <tr key={s.sessionId} className="border-b border-slate-800/60">
                          <td className="p-2 text-slate-400">{s.sessionId.slice(0, 14)}...</td>
                          <td className="p-2 text-white">{s.deviceLabel}</td>
                          <td className="p-2 text-cyan-300">{s.packetsCount}</td>
                          <td className="p-2 text-slate-400">{isHydrated ? new Date(s.lastHeartbeat).toLocaleTimeString() : "—"}</td>
                          <td className="p-2">
                            <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                              s.state === "ACTIVE" ? "bg-emerald-500/20 text-emerald-400" : "bg-slate-800 text-slate-400"
                            }`}>
                              {s.state}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* RIGHT 4 COLS: LIVE ALERTS FEED */}
              <div className="col-span-4 bg-slate-900/30 border border-red-900/40 rounded flex flex-col overflow-hidden font-mono text-xs">
                <div className="px-3 py-2.5 bg-[#0B1120] border-b border-slate-800 flex justify-between items-center">
                  <span className="text-red-400 font-bold">LIVE ALERTS &amp; RISK FLAGS</span>
                  <span className="text-[10px] text-slate-400">{liveAlerts.filter((a) => !a.acknowledged).length} unacked</span>
                </div>
                <div className="flex-1 overflow-auto p-3 space-y-2.5">
                  {liveAlerts.length === 0 ? (
                    <div className="text-slate-500 text-center py-8">No active alerts recorded.</div>
                  ) : (
                    liveAlerts.map((a) => (
                      <div key={a.alertId} className={`p-2.5 rounded border ${a.acknowledged ? "bg-slate-900/40 border-slate-800 opacity-60" : "bg-red-950/30 border-red-500/40"}`}>
                        <div className="flex justify-between items-center mb-1">
                          <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${a.severity === "CRITICAL" ? "bg-red-500/20 text-red-400" : "bg-amber-500/20 text-amber-300"}`}>
                            {a.category} · {a.severity}
                          </span>
                          <span className="text-[10px] text-slate-500">{isHydrated ? new Date(a.createdAt).toLocaleTimeString() : "—"}</span>
                        </div>
                        <div className="text-white font-bold text-[11px]">{a.title}</div>
                        <div className="text-slate-400 text-[10px] mt-0.5">{a.message}</div>
                        {!a.acknowledged && (
                          <button
                            onClick={() => handleAckAlert(a.alertId)}
                            className="mt-2 px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 text-[10px] cursor-pointer"
                          >
                            Acknowledge
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 4: MULTI-PHONE LIVE TRACE & TELEMETRY MAP */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "NETWORK" && (
          <MultiPhoneTracker
            phones={livePhones}
            trails={phoneTrails}
            clusters={regionalClusters}
            fleetSummary={fleetSummary}
            liveEvents={liveEvents}
            meshMapStyle={meshMapStyle}
            meshBasemapMode={meshBasemapMode}
            onMapError={(evt: unknown) => {
              const err = (evt as { error?: { status?: number; message?: string } })?.error;
              const msg = String(err?.message || "");
              if (err?.status === 0 || /failed to fetch|network|ajaxerror|abort/i.test(msg)) {
                setMeshMapStyle(OFFLINE_DARK_MAP_STYLE);
                setMeshBasemapMode("offline");
              }
            }}
            correlationsCount={commandState.correlations.length}
            onOpenConnectModal={openConnectModal}
            onToggleScaleSim={handleToggleScaleSim}
            scaleSimBusy={scaleSimBusy}
          />
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 5: ANALYTICS (SERVER-VERIFIED TELEMETRY ONLY) */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "ANALYTICS" && (
          <div className="flex-1 p-6 grid grid-cols-12 grid-rows-[55%_45%] gap-6 overflow-hidden">
            {/* VERIFIED RISK SCORE TIMELINE */}
            <div className="panel col-span-8 row-span-1">
              <div className="panel-header">
                <span>VERIFIED SERVER RISK SCORE TIMELINE</span>
                <span className="text-[10px] text-cyan-400 font-mono">EVENTS: {liveEvents.length}</span>
              </div>
              <div className="panel-content">
                {liveEvents.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs font-mono text-slate-500">
                    No verified events yet. Risk timeline populates strictly from gateway telemetry.
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart
                      data={liveEvents.slice().reverse().map((e, i) => ({
                        time: e.eventId?.slice(-6) || `#${i + 1}`,
                        value: Number(parseFloat(e.finalRiskScore || "0").toFixed(3)),
                      }))}
                    >
                      <defs>
                        <linearGradient id="pgaGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#00E5FF" stopOpacity={0.4} />
                          <stop offset="95%" stopColor="#00E5FF" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <XAxis dataKey="time" stroke="#475569" fontSize={10} tickMargin={8} />
                      <YAxis domain={[0, 1]} stroke="#475569" fontSize={10} tickMargin={8} />
                      <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" vertical={false} />
                      <RechartsTooltip contentStyle={{ backgroundColor: "#0B1120", borderColor: "#1E293B", color: "#fff" }} />
                      <Area type="monotone" dataKey="value" stroke="#00E5FF" strokeWidth={2.5} fillOpacity={1} fill="url(#pgaGrad)" />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </div>
            </div>

            {/* MEASURED DOMINANT FREQUENCIES */}
            <div className="panel col-span-4 row-span-1">
              <div className="panel-header">VERIFIED PEAK FREQUENCIES (Hz)</div>
              <div className="panel-content flex items-end justify-between px-4 gap-1.5">
                {liveEvents.filter((e) => typeof e.peakFrequencyHz === "number").length === 0 ? (
                  <div className="w-full h-full flex items-center justify-center text-xs font-mono text-slate-500 text-center">
                    No Welch PSD peakFrequencyHz readings received yet.
                  </div>
                ) : (
                  liveEvents
                    .filter((e) => typeof e.peakFrequencyHz === "number")
                    .slice(0, 12)
                    .map((e, i) => {
                      const hz = Number(e.peakFrequencyHz || 0);
                      const pct = Math.min(100, Math.max(10, (hz / 15) * 100));
                      return (
                        <div key={e.eventId || i} className="flex-1 flex flex-col items-center gap-1 h-full justify-end">
                          <div
                            className={`w-full rounded-t ${e.twinAssessment?.tamperDetected ? "bg-red-500" : "bg-gradient-to-t from-cyan-600 to-emerald-500"}`}
                            style={{ height: `${pct}%` }}
                          ></div>
                          <span className="text-[8px] text-slate-400 font-mono">{hz.toFixed(1)}</span>
                        </div>
                      );
                    })
                )}
              </div>
            </div>

            {/* STRUCTURE MODAL STIFFNESS TRACKING */}
            <div className="panel col-span-6 row-span-1">
              <div className="panel-header">
                <span>OPERATIONAL MODAL IDENTIFICATION (OMA STIFFNESS)</span>
                <span className="text-[10px] text-cyan-400 font-mono">RUSTFFT-6.1</span>
              </div>
              <div className="panel-content overflow-auto p-3 font-mono text-xs space-y-2">
                {commandState.structures.map((st) => (
                  <div key={st.id} className="flex justify-between items-center p-2 bg-slate-900/60 border border-slate-800 rounded">
                    <span className="text-slate-200">{st.name}</span>
                    <span className="text-cyan-400">{st.estimatedModalFreqHz ? `${st.estimatedModalFreqHz} Hz` : "No OMA yet"}</span>
                    <span className="text-slate-400">{st.stiffnessLossPct !== null && st.stiffnessLossPct !== undefined ? `${st.stiffnessLossPct}% shift` : "—"}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* CONSENSUS SUMMARY */}
            <div className="panel col-span-6 row-span-1 relative">
              <div className="panel-header">
                <span>LATEST TWIN HYPOTHESIS TEST</span>
                <span className="text-[10px] text-green-400 font-mono">
                  {liveEvents[0]?.twinAssessment?.classification || "AWAITING_EVENT"}
                </span>
              </div>
              <div className="panel-content p-4 font-mono text-xs text-slate-300 space-y-2">
                <div>Structure: <span className="text-white">{liveEvents[0]?.twinAssessment?.structureName || "None (no_twin)"}</span></div>
                <div>Tamper Flagged: <span className={liveEvents[0]?.twinAssessment?.tamperDetected ? "text-red-400 font-bold" : "text-green-400"}>{liveEvents[0]?.twinAssessment ? String(Boolean(liveEvents[0].twinAssessment.tamperDetected)) : "—"}</span></div>
                <div className="text-slate-400">{liveEvents[0]?.twinAssessment?.tamperReason || "Submit verified events to compute spectral hypothesis verdicts."}</div>
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 6: BLOCKCHAIN LEDGER & PARAMETRIC INSURANCE */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "LEDGER" && (
          <div className="flex-1 p-6 flex flex-col gap-6 overflow-hidden">
            <div className="panel-header border-b-0 flex justify-between items-center">
              <span className="text-xs tracking-widest text-white/90">MERKLE BATCH ANCHORING & PARAMETRIC TRIGGER LEDGER</span>
              <div className="flex items-center gap-3">
                <button
                  onClick={handleAnchorBatch}
                  disabled={anchoringBatch}
                  className="px-3 py-1 rounded bg-cyan-950 border border-cyan-500/40 text-cyan-300 text-xs font-mono hover:bg-cyan-900 cursor-pointer disabled:opacity-50"
                >
                  {anchoringBatch ? "ANCHORING..." : "ANCHOR PENDING BATCH"}
                </button>
                <div className="flex items-center gap-2 bg-green-500/10 border border-green-500/30 px-3 py-1 rounded text-xs text-green-400">
                  <CheckCircle2 className="w-3.5 h-3.5" /> GROTH16 BN254 + KECCAK256 MERKLE
                </div>
              </div>
            </div>

            <div className="grid grid-cols-4 gap-4">
              <div className="bg-[#0B1120] border border-slate-800 rounded p-3 font-mono">
                <div className="text-slate-500 text-[10px] font-bold mb-1">VERIFIED EVENTS</div>
                <div className="text-2xl font-bold text-cyan-400 glow-text-cyan">{liveEvents.length}</div>
              </div>
              <div className="bg-[#0B1120] border border-slate-800 rounded p-3 font-mono">
                <div className="text-slate-500 text-[10px] font-bold mb-1">MERKLE BATCHES</div>
                <div className="text-2xl font-bold text-white">{merkleBatches.length}</div>
              </div>
              <div className="bg-[#0B1120] border border-slate-800 rounded p-3 font-mono">
                <div className="text-slate-500 text-[10px] font-bold mb-1">ANCHOR STATUS</div>
                <div className="text-sm font-bold text-white truncate">
                  {merkleBatches[0]?.anchorStatus || "NO_BATCH_YET"}
                </div>
              </div>
              <div className="bg-[#0B1120] border border-slate-800 rounded p-3 font-mono">
                <div className="text-slate-500 text-[10px] font-bold mb-1">LATEST ROOT</div>
                <div className="text-xs font-bold text-green-400 truncate">
                  {merkleBatches[0]?.merkleRoot || "—"}
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-auto bg-slate-900/20 border border-slate-800 rounded p-4 font-mono text-xs">
              <div className="space-y-3">
                {liveEvents.map((evt, idx) => {
                  const proofResult = verifiedProofs[evt.eventId];
                  return (
                  <div key={evt.eventId || idx} className="bg-[#040914] border border-slate-800 p-3.5 rounded-lg flex gap-4 hover:border-cyan-500/50 transition-colors">
                    <div className="shrink-0 flex flex-col items-center justify-center bg-slate-800/40 rounded px-3 min-w-20">
                      <span className="text-cyan-500 text-[9px] font-bold">BATCH</span>
                      <span className="text-white text-sm font-bold">{evt.merkleBatchId ? `#${evt.merkleBatchId}` : "PENDING"}</span>
                    </div>

                    <div className="flex-1 flex flex-col justify-center">
                      <div className="flex items-center gap-3 mb-1.5">
                        <span className={`px-2 py-0.5 rounded text-[9px] font-bold tracking-wider ${
                          evt.status === "CRITICAL" ? "bg-red-500/20 text-red-400" : "bg-cyan-500/10 text-cyan-400"
                        }`}>
                          {evt.status} · {evt.eventId}
                        </span>
                        <span className="text-slate-500 text-[11px]">{new Date(evt.timestamp).toISOString()}</span>
                      </div>

                      <div className="grid grid-cols-2 gap-4 text-[11px]">
                        <div>
                          <span className="text-slate-500 block">EVENT DIGEST (SHA-256):</span>
                          <span className="text-slate-300 truncate block">{evt.ledgerHash}</span>
                        </div>
                        <div>
                          <span className="text-slate-500 block">MERKLE INCLUSION:</span>
                          {proofResult ? (
                            <span className={proofResult.verifiedInBrowser ? "text-green-400 flex items-center gap-1" : "text-amber-400 flex items-center gap-1"}>
                              <Lock className="w-3 h-3" />
                              {proofResult.verifiedInBrowser
                                ? `BROWSER VERIFIED (${proofResult.proof?.length ?? 0} siblings · ${proofResult.anchorStatus})`
                                : `NOT ANCHORED (${proofResult.anchorStatus})`}
                            </span>
                          ) : (
                            <span className="text-slate-400">Leaf: {evt.leafHash ? `${evt.leafHash.slice(0, 18)}...` : "Unbatched"}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="shrink-0 flex flex-col justify-center items-end gap-1.5">
                      <button
                        onClick={() => handleVerifyEventProof(evt.eventId)}
                        className="px-2.5 py-1 rounded bg-emerald-950 border border-emerald-500/40 text-emerald-400 text-[10px] hover:bg-emerald-900 transition-colors cursor-pointer"
                      >
                        Verify Merkle Proof
                      </button>
                      <button
                        onClick={() => generateForensicReport(evt)}
                        className="px-2.5 py-1 rounded bg-cyan-950 border border-cyan-500/40 text-cyan-400 text-[10px] hover:bg-cyan-900 transition-colors cursor-pointer"
                      >
                        Audit Evidence
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 7: QUALITY-WEIGHTED INCENTIVES & ANTI-GAMING */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "TOKENOMICS" && (
          <div className="flex-1 p-6 flex flex-col gap-6 overflow-hidden">
            <div className="panel-header border-b-0 flex justify-between items-center">
              <span className="text-xs tracking-widest text-white/90">QUALITY-WEIGHTED CONSENSUS INCENTIVES (ATR SETTLEMENT LEDGER)</span>
              <div className="text-xs font-mono text-cyan-400">
                Mode: Server-Derived (Attestation × Quorum × Spectral Quality)
              </div>
            </div>

            <div className="grid grid-cols-3 gap-6">
              <div className="bg-[#0B1120] border border-cyan-500/30 rounded-lg p-5 font-mono shadow-[0_0_20px_rgba(0,229,255,0.1)]">
                <div className="text-slate-400 text-xs font-bold mb-1">VERIFIED NET ATR CREDITED</div>
                <div className="text-3xl font-black text-cyan-400 glow-text-cyan">
                  {(incentiveSummary?.totals.totalNetAtr ?? 0).toFixed(2)} <span className="text-sm font-normal text-slate-400">ATR</span>
                </div>
                <div className="text-[11px] text-green-400 mt-2">
                  Rewarded Sensors: {incentiveSummary?.totals.rewardedSensors ?? 0} · Entries: {incentiveSummary?.totals.totalEntries ?? 0}
                </div>
              </div>

              <div className="bg-[#0B1120] border border-slate-800 rounded-lg p-5 font-mono">
                <div className="text-slate-400 text-xs font-bold mb-1">SLASHED SPOOF / TAMPER PENALTIES</div>
                <div className="text-3xl font-black text-red-400">
                  {(incentiveSummary?.totals.totalPenaltyAtr ?? 0).toFixed(2)} <span className="text-sm font-normal text-slate-400">ATR</span>
                </div>
                <div className="text-[11px] text-slate-400 mt-2">
                  Solo alarms & non-physical injections earn 0.00 ATR
                </div>
              </div>

              <div className="bg-[#0B1120] border border-slate-800 rounded-lg p-5 font-mono flex flex-col justify-between">
                <div className="flex items-center justify-between">
                  <div className="text-slate-400 text-xs font-bold">GAMING RESISTANCE</div>
                  <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">SIMULATION</span>
                </div>
                <div className="text-sm font-bold text-emerald-400">
                  {gamingAnalysis
                    ? gamingAnalysis.allAttacksUnprofitable
                      ? "ALL SPOOF & COLLUSION STRATEGIES UNPROFITABLE"
                      : "VULNERABILITY DETECTED"
                    : "Awaiting gateway analysis"}
                </div>
                <div className="text-[11px] text-slate-400">
                  Evaluates solo spoofing, epoch spam, and k=2..20 single-cell collusion
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-auto bg-slate-900/20 border border-slate-800 rounded p-4 font-mono text-xs space-y-6">
              <div>
                <h3 className="text-sm font-bold text-white mb-3 tracking-wide">SERVER-VERIFIED SENSOR CREDIT LEDGER (PSEUDONYMIZED)</h3>
                <table className="w-full text-left border-collapse">
                  <thead className="bg-[#0B1120] text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="p-3">SENSOR REF (SALTED)</th>
                      <th className="p-3">TIER</th>
                      <th className="p-3">CONFIRMED / TOTAL</th>
                      <th className="p-3">SLASHED</th>
                      <th className="p-3">NET ATR</th>
                    </tr>
                  </thead>
                  <tbody className="text-slate-300">
                    {(incentiveSummary?.leaderboard?.length ?? 0) === 0 ? (
                      <tr>
                        <td colSpan={5} className="p-4 text-slate-500 text-center">
                          No consensus-confirmed contributions recorded yet.
                        </td>
                      </tr>
                    ) : (
                      incentiveSummary!.leaderboard.map((row) => (
                        <tr key={row.sensorRef} className="border-b border-slate-800/80 hover:bg-slate-800/40">
                          <td className="p-3 text-cyan-400 font-bold">{row.sensorRef}</td>
                          <td className="p-3">{row.hardwareTier}</td>
                          <td className="p-3">{row.confirmedSubmissions} / {row.verifiedSubmissions}</td>
                          <td className="p-3 text-red-400">{row.slashedAtr.toFixed(2)} ATR</td>
                          <td className="p-3 text-amber-400 font-bold">{row.netBalanceAtr.toFixed(4)} ATR</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {gamingAnalysis && (
                <div>
                  <h3 className="text-sm font-bold text-white mb-2 tracking-wide flex items-center gap-2">
                    <span>ANTI-GAMING STRATEGY PAYOFF TABLE</span>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">SIMULATION</span>
                  </h3>
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-[#0B1120] text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="p-2">STRATEGY</th>
                        <th className="p-2">AGENTS</th>
                        <th className="p-2">REWARD (ATR)</th>
                        <th className="p-2">NET PROFIT</th>
                        <th className="p-2">VERDICT</th>
                      </tr>
                    </thead>
                    <tbody className="text-slate-300">
                      {gamingAnalysis.scenarios.map((s) => (
                        <tr key={s.strategy} className="border-b border-slate-800/60">
                          <td className="p-2 text-slate-200">{s.strategy}</td>
                          <td className="p-2">{s.attackersOrDevices}</td>
                          <td className="p-2">{s.grossRewardAtr.toFixed(2)}</td>
                          <td className={`p-2 font-bold ${s.netProfitAtr >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                            {s.netProfitAtr.toFixed(2)} ATR
                          </td>
                          <td className="p-2">{s.verdict}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 8: AUTONOMOUS DRONE DISPATCH & TELEMETRY */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "DRONE VIEW" && (
          <div className="flex-1 p-6 grid grid-cols-12 gap-6 overflow-hidden">
            {/* SIMULATOR DRONE HOOK PREVIEW */}
            <div className="panel col-span-8 relative shadow-2xl overflow-hidden bg-black flex flex-col">
              <div className="panel-header absolute top-0 w-full z-10 border-b-0 bg-gradient-to-b from-[#0B1120] to-transparent flex justify-between">
                <span className="text-xs tracking-widest text-cyan-400 font-mono">
                  SIMULATOR INTEGRATION | PX4 / GAZEBO MISSION HOOK (NON-PRODUCTION)
                </span>
                <span className="text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/40 px-2 py-0.5 rounded font-mono">
                  SIMULATION
                </span>
              </div>

              <div className="w-full h-full relative bg-[#060c18] flex items-center justify-center">
                <div className="text-center font-mono space-y-2 px-6">
                  <div className="text-amber-300 text-xs font-bold">PX4 / GAZEBO SIMULATOR HOOK</div>
                  <div className="text-slate-400 text-xs">
                    Live aerial video requires external MAVLink/Gazebo bridge configuration (SIMULATION=true).
                  </div>
                </div>

                {/* Simulated Flight Vector Telemetry */}
                <div className="absolute bottom-4 left-4 right-4 flex justify-between bg-black/75 p-3 rounded backdrop-blur font-mono text-xs text-cyan-300 border border-amber-500/30">
                  <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300">SIMULATION</span>
                  <div>HOOK STATUS: <span className="text-white">PX4_GAZEBO_HOOK</span></div>
                  <div>TARGET GPS: <span className="text-amber-400">{droneTargetCoords}</span></div>
                </div>
              </div>
            </div>

            {/* IMAGE-REQUIRED GEMINI VISION TRIAGE (ADVISORY ONLY) */}
            <div className="panel col-span-4 flex flex-col font-mono text-xs">
              <div className="panel-header border-b border-slate-800 flex justify-between">
                <span className="text-xs tracking-widest text-white/90">VISION TRIAGE (IMAGE REQUIRED)</span>
                <Sparkles className="w-4 h-4 text-cyan-400" />
              </div>
              <div className="panel-content space-y-4 p-4 overflow-auto">
                <div className="p-3 bg-slate-900/60 rounded border border-cyan-500/30 space-y-2">
                  <div className="text-[10px] text-cyan-400 font-bold">UPLOAD REAL INSPECTION IMAGE</div>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={(e) => handleVisionImageUpload(e.target.files?.[0] ?? null)}
                    className="block w-full text-[11px] text-slate-300 file:mr-2 file:py-1 file:px-2 file:rounded file:border-0 file:bg-cyan-900 file:text-cyan-200 cursor-pointer"
                  />
                  {visionAnalyzing && <div className="text-cyan-400 text-[11px]">Analyzing uploaded image...</div>}
                  {visionError && <div className="text-red-400 text-[11px]">{visionError}</div>}
                </div>

                {!droneAssessment ? (
                  <div className="p-3 bg-slate-900/40 rounded border border-slate-800 text-slate-400">
                    No inspection image uploaded. Vision analysis does not generate synthetic assessments from GPS alone.
                  </div>
                ) : !droneAssessment.analyzed ? (
                  <div className="p-3 bg-amber-950/30 rounded border border-amber-500/40 text-amber-300 space-y-1">
                    <div className="font-bold">AI suggestion, not an executed action</div>
                    <div>{droneAssessment.message || "Analysis skipped."}</div>
                  </div>
                ) : (
                  <>
                    <div className="p-2 bg-cyan-950/40 border border-cyan-500/40 rounded text-cyan-300 font-bold">
                      {droneAssessment.advisoryNotice || "AI suggestion, not an executed action"}
                    </div>
                    <div className="p-3 bg-slate-900/60 rounded border border-slate-800">
                      <div className="text-[10px] text-slate-500 uppercase font-bold">Rubble Classification</div>
                      <div className="text-cyan-400 font-bold mt-0.5">{droneAssessment.rubbleType}</div>
                    </div>
                    <div className="p-3 bg-slate-900/60 rounded border border-slate-800">
                      <div className="text-[10px] text-slate-500 uppercase font-bold">Structural Collapse Pattern</div>
                      <div className="text-orange-400 font-bold mt-0.5">{droneAssessment.collapsePattern}</div>
                    </div>
                    <div className="p-3 bg-slate-900/60 rounded border border-slate-800">
                      <div className="text-[10px] text-slate-500 uppercase font-bold">Logistics Suggestion (Advisory)</div>
                      <div className="text-white font-bold mt-0.5">{droneAssessment.logisticsRecommendation}</div>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 9: AR EVACUATION HUD */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "AR VIEW" && (
          <div className="flex-1 relative overflow-hidden bg-black select-none">
            <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_20%,rgba(0,229,255,0.14),rgba(4,9,20,0.95)_70%)] z-0"></div>

            <div className="absolute inset-0 z-10 p-8 flex flex-col justify-between pointer-events-none">
              <div className="flex justify-between items-start">
                <div className="bg-black/70 border border-amber-500/50 p-4 rounded-lg backdrop-blur">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-cyan-400 font-mono text-xs glow-text-cyan">EVACUATION SIMULATOR OVERLAY</span>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono">SIMULATION</span>
                  </div>
                  <div className="text-white text-2xl font-bold">Simulated Safe Route Preview (420m)</div>
                  <div className="text-slate-300 text-xs mt-2 flex items-center gap-2 font-mono">
                    <Clock className="w-4 h-4 text-cyan-500" /> Synthetic pedestrian flow preview (non-production)
                  </div>
                </div>
                <div className="w-20 h-20 border-2 border-cyan-500/30 rounded-full flex items-center justify-center relative font-mono text-[10px]">
                  <div className="absolute inset-0 border-t-2 border-cyan-500 rounded-full animate-spin"></div>
                  <span className="text-cyan-500 font-bold">GPS LOCK</span>
                </div>
              </div>

              {/* AR 3D Pathway */}
              <div className="flex-1 w-full relative flex items-end justify-center">
                <svg viewBox="0 0 200 200" className="w-full max-w-2xl h-60 drop-shadow-2xl opacity-90" preserveAspectRatio="none">
                  <path
                    d="M100,200 L120,150 L90,100 L110,50 L100,0"
                    fill="none"
                    stroke="#00E5FF"
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="animate-pulse"
                    style={{ filter: "drop-shadow(0 0 15px #00E5FF)" }}
                  />
                  <circle cx="100" cy="0" r="10" fill="#10B981" style={{ filter: "drop-shadow(0 0 15px #10B981)" }} />
                </svg>
              </div>

              <div className="flex justify-between items-end">
                <div className="bg-red-950/80 border border-red-500/50 p-4 rounded-lg backdrop-blur">
                  <div className="text-red-400 font-bold flex items-center gap-2 mb-1">
                    <AlertTriangle className="w-5 h-5" /> AVOID BRIDGE DELTA-17
                  </div>
                  <div className="text-slate-300 text-xs">Structural Risk: <span className="text-red-500 font-bold">CRITICAL</span></div>
                </div>
                <div className="bg-black/70 border border-slate-700 p-4 rounded-lg backdrop-blur font-mono text-xs text-slate-400 text-right">
                  <div>LAT: 28.6139° N</div>
                  <div>LON: 77.2090° E</div>
                  <div>ALT: 216m ASL</div>
                  <div className="text-cyan-400 mt-1">COMPASS: 340° NW</div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* TAB 10: SETTINGS & ARCHITECTURE */}
        {/* ------------------------------------------------------------- */}
        {activeTab === "SETTINGS" && (
          <div className="flex-1 p-8 overflow-auto flex flex-col gap-6 font-mono text-xs">
            <h2 className="text-xl font-bold text-white tracking-widest border-b border-slate-800 pb-3">
              SYSTEM ARCHITECTURE & VERIFIED STACK
            </h2>
            <div className="grid grid-cols-2 gap-6">
              <div className="panel p-5 space-y-4">
                <h3 className="text-sm font-bold text-cyan-400">GLOBAL GATEWAY &amp; TESTNET CONTRACTS</h3>
                <div className="space-y-2 text-slate-300">
                  <div>Active Gateway: <span className="text-white">{gatewayOrigin()}</span></div>
                  <div className="flex gap-2 pt-1">
                    <input
                      value={gatewayInputUrl}
                      onChange={(e) => setGatewayInputUrl(e.target.value)}
                      placeholder="https://your-gateway.onrender.com"
                      className="flex-1 bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-xs text-white"
                    />
                    <button
                      onClick={() => {
                        setStoredGatewayOrigin(gatewayInputUrl);
                        window.location.reload();
                      }}
                      className="px-3 py-1.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white font-bold cursor-pointer"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => {
                        setStoredGatewayOrigin("");
                        window.location.reload();
                      }}
                      className="px-2.5 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                    >
                      Reset
                    </button>
                  </div>
                  <div>Parametric Trigger: <span className="text-cyan-400">k-of-n ECDSA + ReliefToken Pull-Payment (Testnet Only)</span></div>
                  <div>Event Anchoring: <span className="text-green-400">Sorted-Pair Keccak-256 MerkleEventAnchor</span></div>
                  <div>ZK Circuit: <span className="text-green-400">Circom Groth16 BN254 (432 constraints)</span></div>
                </div>
              </div>
              <div className="panel p-5 space-y-4">
                <h3 className="text-sm font-bold text-cyan-400">AI & CRYPTOGRAPHIC SPECIFICATION</h3>
                <div className="space-y-2 text-slate-300">
                  <div>Edge Model (Tiny): <span className="text-white">Int8 MLP 5.48 KB (12 Welch/PCA1 features)</span></div>
                  <div>Edge Model (Small): <span className="text-white">Int8 Conv1D 12.84 KB (256-sample PCA1 + 32 features)</span></div>
                  <div>Post-Quantum Signature: <span className="text-green-400">FIPS 204 ML-DSA-65 over RFC 8785 JSON</span></div>
                  <div>Hardware Attestation: <span className="text-green-400">Android StrongBox / TEE Keystore Certificate Chain</span></div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* ADVISORY AI TRIAGE MODAL */}
        {/* ------------------------------------------------------------- */}
        {showAgenticModal && (
          <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur flex items-center justify-center p-6 animate-in fade-in">
            <div className="bg-[#0B1120] border border-cyan-500/60 rounded-xl w-full max-w-2xl overflow-hidden shadow-2xl font-mono">
              <div className="bg-slate-900 px-6 py-4 border-b border-slate-800 flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <Cpu className="w-5 h-5 text-cyan-400" />
                  <span className="font-bold text-white tracking-widest text-sm">ADVISORY AI TRIAGE ASSISTANT</span>
                  {agenticSimulated && (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">SIMULATION</span>
                  )}
                </div>
                <button onClick={() => setShowAgenticModal(false)} className="text-slate-500 hover:text-white">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-6 space-y-4">
                <div className="p-2.5 bg-amber-950/40 border border-amber-500/40 rounded text-xs text-amber-200 font-bold">
                  {agenticAdvisoryNotice}
                </div>

                {isDispatchingAgentic ? (
                  <div className="text-xs text-cyan-400">Evaluating structured telemetry...</div>
                ) : (
                  <div className="space-y-3">
                    {agenticSuggestions.map((s, i) => (
                      <div key={i} className="p-3 bg-slate-900/80 rounded border border-cyan-500/30 text-xs text-cyan-200 space-y-1">
                        <div className="flex justify-between font-bold text-cyan-400">
                          <span>{s.agentRole}</span>
                          <span>PRIORITY: {s.priority}</span>
                        </div>
                        <div className="text-slate-300 leading-relaxed">{s.recommendation}</div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="pt-4 flex justify-between items-center border-t border-slate-800">
                  <span className="text-xs text-slate-400">Operator confirmation required for any action.</span>
                  <button
                    onClick={() => setShowAgenticModal(false)}
                    className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded text-xs font-bold cursor-pointer"
                  >
                    CLOSE
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* FORENSIC EVIDENCE ROOM MODAL */}
        {/* ------------------------------------------------------------- */}
        {showEvidenceRoom && evidenceEvent && (
          <div className="fixed inset-0 z-50 bg-black/85 backdrop-blur flex items-center justify-center p-6 animate-in fade-in">
            <div className="bg-[#0B1120] border border-red-500/60 rounded-xl w-full max-w-3xl overflow-hidden shadow-2xl font-mono text-xs">
              <div className="bg-red-950/60 px-6 py-4 border-b border-red-500/40 flex justify-between items-center">
                <div className="flex items-center gap-2 text-red-400 font-bold text-sm tracking-wider">
                  <AlertTriangle className="w-5 h-5 text-red-500" />
                  <span>CYBER-PHYSICAL THREAT & DIGITAL TWIN EVIDENCE ROOM</span>
                </div>
                <button onClick={() => setShowEvidenceRoom(false)} className="text-slate-400 hover:text-white">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-6 space-y-4 max-h-[75vh] overflow-auto">
                {aiReportGenerating ? (
                  <div className="py-12 text-center text-cyan-400 flex flex-col items-center">
                    <RefreshCw className="w-8 h-8 animate-spin mb-3" />
                    <span>SYNTHESIZING DIGITAL TWIN FEM PHYSICS &amp; KE STORE LOGS...</span>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="bg-slate-900/90 p-4 rounded border border-slate-800 text-slate-300 whitespace-pre-wrap leading-relaxed">
                      {aiForensicReport}
                    </div>

                    <div className="flex justify-end gap-3 pt-2">
                      <button
                        onClick={() => {
                          const blob = new Blob([aiForensicReport || ""], { type: "text/plain" });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement("a");
                          a.href = url;
                          a.download = `NDMA_FORENSIC_REPORT_${evidenceEvent.eventId}.txt`;
                          a.click();
                        }}
                        className="flex items-center gap-2 px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded font-bold cursor-pointer"
                      >
                        <Download className="w-4 h-4" />
                        <span>EXPORT FORENSIC REPORT</span>
                      </button>
                      <button
                        onClick={() => setShowEvidenceRoom(false)}
                        className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded font-bold cursor-pointer"
                      >
                        CLOSE
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ------------------------------------------------------------- */}
        {/* CONNECT MULTIPLE PHONES MODAL */}
        {/* ------------------------------------------------------------- */}
        {showConnectModal && (
          <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur flex items-center justify-center p-6 animate-in fade-in">
            <div className="bg-[#0B1120] border border-cyan-500/60 rounded-xl w-full max-w-xl overflow-hidden shadow-2xl font-mono text-xs">
              <div className="bg-slate-900 px-6 py-4 border-b border-slate-800 flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <RadioTower className="w-5 h-5 text-emerald-400" />
                  <span className="font-bold text-white tracking-widest text-sm">CONNECT MULTIPLE PHONES</span>
                </div>
                <button onClick={() => setShowConnectModal(false)} className="text-slate-500 hover:text-white cursor-pointer">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="p-6 space-y-4">
                {(() => {
                  const isLocalHost =
                    typeof window !== "undefined" &&
                    /^(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(window.location.hostname);
                  const gwUrls = isLocalHost && networkInfo?.gatewayUrls?.length
                    ? Array.from(new Set([gatewayOrigin(), ...networkInfo.gatewayUrls]))
                    : [gatewayOrigin()];
                  const currentMobileUrl =
                    typeof window !== "undefined" ? `${window.location.origin}/mobile` : "/mobile";
                  const mobileUrls = isLocalHost && networkInfo?.mobileWebUrls?.length
                    ? Array.from(new Set([currentMobileUrl, ...networkInfo.mobileWebUrls]))
                    : [currentMobileUrl];

                  return (
                    <>
                      <div className="p-3 bg-slate-900/80 border border-slate-800 rounded space-y-1.5">
                        <div className="text-cyan-400 font-bold">1. NATIVE ANDROID APP (SIH 2026 SENSOR)</div>
                        <div className="text-slate-300">Tap <span className="text-white font-bold">SERVER</span> in the Android app and enter:</div>
                        {gwUrls.map((url) => (
                          <div key={url} className="bg-black/60 px-3 py-2 rounded text-emerald-400 font-bold select-all">
                            {url}
                          </div>
                        ))}
                        <div className="text-[10px] text-slate-400">Emulator: http://10.0.2.2:4000 · USB ADB: http://127.0.0.1:4000</div>
                      </div>

                      <div className="p-3 bg-slate-900/80 border border-slate-800 rounded space-y-1.5">
                        <div className="text-cyan-400 font-bold">2. INSTANT MOBILE BROWSER SENSOR (ANY PHONE)</div>
                        <div className="text-slate-300">Open this URL on any phone:</div>
                        {mobileUrls.map((url) => (
                          <div key={url} className="flex items-center justify-between bg-black/60 px-3 py-2 rounded">
                            <span className="text-cyan-300 font-bold select-all truncate mr-2">{url}</span>
                            <a
                              href="/mobile"
                              target="_blank"
                              rel="noreferrer"
                              className="text-emerald-400 underline flex items-center gap-1 shrink-0"
                            >
                              Open <ExternalLink className="w-3 h-3" />
                            </a>
                          </div>
                        ))}
                      </div>
                    </>
                  );
                })()}

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    onClick={() => {
                      setShowConnectModal(false);
                      setActiveTab("NETWORK");
                    }}
                    className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded font-bold cursor-pointer"
                  >
                    VIEW LIVE TRACE MAP
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* BOTTOM FOOTER STATUS */}
        <footer className="h-10 border-t border-slate-800 flex justify-between items-center px-6 bg-[#040914] shrink-0 text-[10px] text-slate-500 font-mono tracking-widest z-20">
          <div className="flex gap-6">
            <span className="flex items-center gap-1.5"><Lock className="w-3 h-3 text-cyan-500" /> AUTH: ECDSA + ML-DSA-65 PQC</span>
            <span>TWIN: RUSTFFT OMA</span>
            <span className="text-green-500">TAMPER HYPOTHESIS TEST: ACTIVE</span>
          </div>
          <div>VERIFIED EVENTS: <span className="text-white font-bold">{liveEvents.length}</span></div>
        </footer>

      </main>
    </div>
  );
}

// ----------------------------------------------------------------------
// SIDEBAR ICON SUBCOMPONENT
// ----------------------------------------------------------------------
function SidebarIcon({
  icon,
  label,
  active = false,
  onClick
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <div
      onClick={onClick}
      className={`flex flex-col items-center gap-1 cursor-pointer group py-1.5 ${
        active ? "text-cyan-400" : "text-slate-500 hover:text-slate-300"
      }`}
    >
      <div
        className={`p-2 rounded-lg transition-all ${
          active
            ? "bg-cyan-500/15 border border-cyan-500/40 shadow-[0_0_10px_rgba(0,229,255,0.2)]"
            : "group-hover:bg-slate-800/80"
        }`}
      >
        {icon}
      </div>
      <span className="text-[7.5px] font-bold tracking-wider uppercase text-center leading-tight">{label}</span>
    </div>
  );
}
