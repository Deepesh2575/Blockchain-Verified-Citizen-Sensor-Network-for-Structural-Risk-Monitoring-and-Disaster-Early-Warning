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

  useEffect(() => {
    const origin = gatewayOrigin();
    const token = gatewayToken();
    let socket: Socket | null = null;
    let cancelled = false;

    const pull = async () => {
      try {
        const res = await fetch(`${origin}/api/command-state`, {
          headers: gatewayAuthHeaders(),
        });
        if (!res.ok) throw new Error("command-state unavailable");
        const data = (await res.json()) as CommandState;
        if (!cancelled) {
          setRemote(data);
          setConnected(true);
        }
      } catch {
        if (!cancelled) setConnected(false);
      }
    };

    pull();

    try {
      socket = io(origin, {
        transports: ["websocket", "polling"],
        reconnectionAttempts: 8,
        ...(token ? { auth: { token } } : {}),
      });
      socket.on("connect", () => {
        setConnected(true);
        setTransport("socket");
      });
      socket.on("disconnect", () => {
        setTransport("poll");
      });
      socket.on("command:state", (data: CommandState) => {
        setRemote(data);
        setConnected(true);
        setTransport("socket");
      });
      socket.on("fleet:delta", (delta: FleetDelta) => {
        setRemote((prev) => {
          if (!prev) return prev;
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
      if (!socket?.connected) pull();
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(poll);
      socket?.disconnect();
    };
  }, []);

  const fallback = useMemo(() => eventsToCommandState(liveEvents), [liveEvents]);
  const state = remote && remote.structures?.length ? remote : fallback;

  return { state, connected, transport };
}
