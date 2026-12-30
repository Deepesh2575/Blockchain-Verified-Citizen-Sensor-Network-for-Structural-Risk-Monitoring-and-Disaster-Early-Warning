"use client";

import { useEffect, useMemo, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { eventsToCommandState } from "./normalize";
import type { CommandState, FleetDelta, VerifiedEvent } from "./types";
import { gatewayAuthHeaders, gatewayOrigin, gatewayToken } from "./gateway";

export function useCommandFeed(liveEvents: VerifiedEvent[]) {
  const [remote, setRemote] = useState<CommandState | null>(null);
  const [connected, setConnected] = useState(false);
  const [transport, setTransport] = useState<"socket" | "poll">("poll");
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    const origin = gatewayOrigin();
    const token = gatewayToken();
    let socket: Socket | null = null;
    let cancelled = false;
    let inFlight = false;

    const pull = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        const res = await fetch(`${origin}/api/command-state`, {
          headers: gatewayAuthHeaders(),
        });
        if (res.status === 401 || res.status === 403 || res.status === 503) {
          if (!cancelled) {
            setAuthError(`Gateway auth/config HTTP ${res.status}`);
            setConnected(false);
          }
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as CommandState;
        if (!cancelled) {
          setRemote(data);
          setConnected(true);
          setAuthError(null);
        }
      } catch {
        if (!cancelled) setConnected(false);
      } finally {
        inFlight = false;
      }
    };

    pull();

    try {
      socket = io(origin, {
        transports: ["websocket", "polling"],
        reconnectionDelay: 1500,
        reconnectionDelayMax: 10_000,
        timeout: 20_000,
        ...(token ? { auth: { token } } : {}),
      });
      socket.on("connect", () => {
        setConnected(true);
        setTransport("socket");
        setAuthError(null);
        void pull();
      });
      socket.on("connect_error", (err) => {
        if (!cancelled) {
          setTransport("poll");
          if (/unauthorized|auth|token/i.test(err?.message || "")) {
            setAuthError("Invalid GATEWAY_READ_TOKEN");
          }
        }
      });
      socket.on("disconnect", () => {
        if (!cancelled) setTransport("poll");
      });
      socket.on("command:state", (data: CommandState) => {
        setRemote(data);
        setConnected(true);
        setTransport("socket");
        setAuthError(null);
      });
      socket.on("fleet:delta", (delta: FleetDelta) => {
        setRemote((prev) => {
          if (!prev) {
            void pull();
            return prev;
          }
          return {
            ...prev,
            generatedAt: delta.generatedAt,
            fleetSummary: delta.fleetSummary,
            clusters: delta.clusters,
            alerts: delta.alerts,
            serverHealth: delta.serverHealth,
            phones: delta.phones,
            trails: delta.trails,
            stats: {
              ...prev.stats,
              phoneCount: delta.phones.length,
            },
          };
        });
        setConnected(true);
        setTransport("socket");
      });
    } catch {
      setTimeout(() => setTransport("poll"), 0);
    }

    const poll = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!socket?.connected) void pull();
    }, 4000);

    return () => {
      cancelled = true;
      window.clearInterval(poll);
      socket?.disconnect();
    };
  }, []);

  const fallback = useMemo(() => eventsToCommandState(liveEvents), [liveEvents]);
  const state = remote && remote.structures?.length ? remote : fallback;

  return { state, connected, transport, authError };
}
