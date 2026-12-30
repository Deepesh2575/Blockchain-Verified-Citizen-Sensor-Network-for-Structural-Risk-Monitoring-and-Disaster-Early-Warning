"use client";

import { useEffect, useRef, useState } from "react";
import type { CommandState, LayerId, VerifiedEvent } from "@/lib/command/types";
import { flyToLonLat, goToIndiaOverview, type CesiumNS } from "./cameraDirector";
import { bootstrapStaticLayers, syncCommandScene } from "./sceneSync";

export type GlobeSelection =
  | { kind: "sensor"; payload: CommandState["sensors"][number] }
  | { kind: "phone"; payload: NonNullable<CommandState["phones"]>[number] }
  | { kind: "structure"; payload: CommandState["structures"][number] }
  | { kind: "event"; payload: VerifiedEvent }
  | { kind: "camera"; payload: CommandState["cameras"][number] }
  | null;

type Props = {
  state: CommandState;
  layers: Record<LayerId, boolean>;
  playbackMs: number | null;
  focusToken?: string;
  onSelect: (selection: GlobeSelection) => void;
};

let cesiumScriptPromise: Promise<CesiumNS> | null = null;

function ensureCesiumWidgetsCss() {
  if (typeof document === "undefined") return;
  if (document.querySelector('link[data-cesium-widgets="true"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/cesium/Widgets/widgets.css";
  link.setAttribute("data-cesium-widgets", "true");
  document.head.appendChild(link);
}

function loadPrebuiltCesium(): Promise<CesiumNS> {
  const win = window as unknown as { CESIUM_BASE_URL?: string; Cesium?: CesiumNS };
  win.CESIUM_BASE_URL = "/cesium/";
  ensureCesiumWidgetsCss();

  if (win.Cesium) {
    return Promise.resolve(win.Cesium);
  }
  if (cesiumScriptPromise) {
    return cesiumScriptPromise;
  }

  cesiumScriptPromise = new Promise<CesiumNS>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-cesium-bundle="true"]');
    if (existing) {
      if (win.Cesium) {
        resolve(win.Cesium);
        return;
      }
      existing.addEventListener("load", () => {
        if (win.Cesium) resolve(win.Cesium);
        else reject(new Error("Cesium global unavailable after script load"));
      });
      existing.addEventListener("error", () => reject(new Error("Failed to load /cesium/Cesium.js")));
      return;
    }

    const script = document.createElement("script");
    script.src = "/cesium/Cesium.js";
    script.async = true;
    script.setAttribute("data-cesium-bundle", "true");
    script.onload = () => {
      if (win.Cesium) resolve(win.Cesium);
      else reject(new Error("Cesium global missing after /cesium/Cesium.js loaded"));
    };
    script.onerror = () => {
      cesiumScriptPromise = null;
      reject(new Error("Failed to load /cesium/Cesium.js"));
    };
    document.head.appendChild(script);
  });

  return cesiumScriptPromise;
}

export default function CesiumGlobe({ state, layers, playbackMs, focusToken, onSelect }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<import("cesium").Viewer | null>(null);
  const cesiumRef = useRef<CesiumNS | null>(null);
  const introDone = useRef(false);
  const lastCritical = useRef<string | null>(null);
  const onSelectRef = useRef(onSelect);
  const latestStateRef = useRef(state);
  const latestLayersRef = useRef(layers);
  const latestPlaybackRef = useRef(playbackMs);
  const [globeError, setGlobeError] = useState<string | null>(null);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    latestStateRef.current = state;
    latestLayersRef.current = layers;
    latestPlaybackRef.current = playbackMs;
  }, [state, layers, playbackMs]);

  useEffect(() => {
    if (!hostRef.current || viewerRef.current) return;
    let cancelled = false;
    let resizeObs: ResizeObserver | null = null;

    (async () => {
      try {
        const Cesium = await loadPrebuiltCesium();
        if (cancelled || !hostRef.current) return;
        cesiumRef.current = Cesium;

        if (Cesium.Ion) {
          Cesium.Ion.defaultAccessToken = "";
        }

        const credit = document.createElement("div");
        const viewer = new Cesium.Viewer(hostRef.current, {
          animation: false,
          timeline: false,
          geocoder: false,
          homeButton: false,
          sceneModePicker: false,
          baseLayerPicker: false,
          navigationHelpButton: false,
          fullscreenButton: false,
          infoBox: false,
          selectionIndicator: true,
          creditContainer: credit,
          baseLayer: new Cesium.ImageryLayer(
            new Cesium.UrlTemplateImageryProvider({
              url: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png",
              credit: "CARTO",
            }),
          ),
          terrain: undefined,
          skyAtmosphere: false,
        });
        viewer.scene.globe.enableLighting = true;
        viewer.scene.globe.atmosphereLightIntensity = 20;
        viewer.scene.globe.showGroundAtmosphere = true;
        viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#020817");
        viewer.scene.fog.enabled = true;
        viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#00010a");
        viewer.clock.shouldAnimate = true;
        if (viewer.scene.moon) {
          viewer.scene.moon.show = true;
        }
        if (viewer.cesiumWidget?.creditContainer) {
          (viewer.cesiumWidget.creditContainer as HTMLElement).style.display = "none";
        }

        viewer.camera.setView({
          destination: Cesium.Cartesian3.fromDegrees(40, 8, 18_000_000),
        });

        bootstrapStaticLayers(Cesium, viewer);
        syncCommandScene(Cesium, viewer, latestStateRef.current, {
          layers: latestLayersRef.current,
          playbackMs: latestPlaybackRef.current,
        });

        viewer.selectedEntityChanged.addEventListener((entity) => {
          const kind = entity?.properties?.kind?.getValue?.() as GlobeSelection extends infer T
            ? T extends { kind: infer K }
              ? K
              : never
            : never;
          const payload = entity?.properties?.payload?.getValue?.();
          if (kind && payload) {
            onSelectRef.current({ kind, payload } as GlobeSelection);
            if (payload.lon && payload.lat) {
              flyToLonLat(Cesium, viewer, payload.lon, payload.lat, payload.heightM ? 720 : 520);
            } else if (payload.longitude && payload.latitude) {
              flyToLonLat(Cesium, viewer, payload.longitude, payload.latitude, 520);
            }
          }
        });

        viewerRef.current = viewer;
        setGlobeError(null);
        if (!introDone.current) {
          introDone.current = true;
          goToIndiaOverview(Cesium, viewer);
        }

        resizeObs = new ResizeObserver(() => viewer.resize());
        resizeObs.observe(hostRef.current);
      } catch (err) {
        if (!cancelled) {
          setGlobeError(err instanceof Error ? err.message : "Failed to initialize 3D WebGL Globe");
        }
      }
    })();

    return () => {
      cancelled = true;
      resizeObs?.disconnect();
      viewerRef.current?.destroy();
      viewerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium) return;
    syncCommandScene(Cesium, viewer, state, { layers, playbackMs });
  }, [state, layers, playbackMs]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium || !focusToken) return;
    const [kind, id] = focusToken.split(":");
    if (kind === "structure") {
      const s = state.structures.find((x) => x.id === id);
      if (s) flyToLonLat(Cesium, viewer, s.lon, s.lat, 760);
    } else if (kind === "phone") {
      const p = state.phones?.find((x) => x.sensorRef === id);
      if (p) flyToLonLat(Cesium, viewer, p.longitude, p.latitude, 520);
    }
  }, [focusToken, state.structures, state.phones]);

  useEffect(() => {
    const viewer = viewerRef.current;
    const Cesium = cesiumRef.current;
    if (!viewer || !Cesium) return;
    const critical = [...state.events].reverse().find((e) => e.status === "CRITICAL");
    if (critical && critical.eventId !== lastCritical.current) {
      lastCritical.current = critical.eventId;
      flyToLonLat(Cesium, viewer, critical.longitude, critical.latitude, 640);
    }
  }, [state.events]);

  return (
    <div className="relative w-full h-full">
      <div ref={hostRef} className="godseye-canvas absolute inset-0" />
      {globeError && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#020817]/95 text-amber-300 font-mono text-xs p-6 text-center z-10">
          <div>
            <div className="font-bold text-sm mb-1">3D GLOBE INITIALIZATION NOTICE</div>
            <div className="text-slate-400">{globeError}</div>
          </div>
        </div>
      )}
    </div>
  );
}
