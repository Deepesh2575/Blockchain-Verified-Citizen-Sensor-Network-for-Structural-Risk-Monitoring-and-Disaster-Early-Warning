export function gatewayOrigin() {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const qp = params.get("gateway")?.trim();
    if (qp) {
      const normalized = (/^https?:\/\//i.test(qp) ? qp : `https://${qp}`).replace(/\/+$/, "");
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
        return (/^https?:\/\//i.test(saved) ? saved : `https://${saved}`).replace(/\/+$/, "");
      }
    } catch {
      // Ignore storage errors
    }
  }

  const configuredOrigin = process.env.NEXT_PUBLIC_GATEWAY_URL?.trim();

  if (configuredOrigin) {
    const origin = /^https?:\/\//i.test(configuredOrigin)
      ? configuredOrigin
      : `https://${configuredOrigin}`;
    return origin.replace(/\/+$/, "");
  }

  if (typeof window === "undefined") return "http://localhost:4000";
  return `${window.location.protocol}//${window.location.hostname || "localhost"}:4000`;
}

export function setStoredGatewayOrigin(url: string) {
  if (typeof window === "undefined") return;
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) {
    window.localStorage.removeItem("csn_gateway_url");
    return;
  }
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  window.localStorage.setItem("csn_gateway_url", normalized);
}

export function gatewayToken() {
  return process.env.NEXT_PUBLIC_GATEWAY_TOKEN?.trim() || "";
}

export function gatewayAuthHeaders(): Record<string, string> {
  const token = gatewayToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
