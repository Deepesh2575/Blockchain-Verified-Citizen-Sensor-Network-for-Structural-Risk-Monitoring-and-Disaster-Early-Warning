interface CsnRuntimeConfig {
  gatewayUrl?: string;
  gatewayToken?: string;
}

declare global {
  interface Window {
    __CSN_RUNTIME_CONFIG__?: CsnRuntimeConfig;
  }
}

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function gatewayOrigin() {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const qp = params.get("gateway")?.trim();
    if (qp) {
      const normalized = normalizeOrigin(qp);
      try {
        window.localStorage.setItem("csn_gateway_url", normalized);
      } catch {
        // Ignore storage errors
      }
      return normalized;
    }
    try {
      const saved = window.localStorage.getItem("csn_gateway_url")?.trim();
      if (saved) {
        return normalizeOrigin(saved);
      }
    } catch {
      // Ignore storage errors
    }
    const runtimeUrl = window.__CSN_RUNTIME_CONFIG__?.gatewayUrl?.trim();
    if (runtimeUrl) {
      return normalizeOrigin(runtimeUrl);
    }
  }

  const configuredOrigin =
    process.env.GATEWAY_PUBLIC_URL?.trim() ||
    process.env.NEXT_PUBLIC_GATEWAY_URL?.trim();

  if (configuredOrigin) {
    return normalizeOrigin(configuredOrigin);
  }

  if (typeof window === "undefined") return "http://localhost:4000";
  return `${window.location.protocol}//${window.location.hostname || "localhost"}:4000`;
}

export function setStoredGatewayOrigin(url: string) {
  if (typeof window === "undefined") return;
  const normalized = normalizeOrigin(url);
  if (!normalized) {
    window.localStorage.removeItem("csn_gateway_url");
    return;
  }
  window.localStorage.setItem("csn_gateway_url", normalized);
}

export function gatewayToken() {
  if (typeof window !== "undefined") {
    const runtimeToken = window.__CSN_RUNTIME_CONFIG__?.gatewayToken?.trim();
    if (runtimeToken) return runtimeToken;
  }
  return (
    process.env.GATEWAY_READ_TOKEN?.trim() ||
    process.env.NEXT_PUBLIC_GATEWAY_TOKEN?.trim() ||
    ""
  );
}

export function gatewayAuthHeaders(): Record<string, string> {
  const token = gatewayToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
