export function gatewayOrigin() {
  const configuredOrigin = process.env.NEXT_PUBLIC_GATEWAY_URL?.trim();

  if (configuredOrigin) {
    const origin = /^https?:\/\//i.test(configuredOrigin)
      ? configuredOrigin
      : `https://${configuredOrigin}`;
    return origin.replace(/\/+$/, "");
  }

  if (typeof window === "undefined") return "http://localhost:4000";
  return `http://${window.location.hostname || "localhost"}:4000`;
}

export function gatewayToken() {
  return process.env.NEXT_PUBLIC_GATEWAY_TOKEN?.trim() || "";
}

export function gatewayAuthHeaders(): Record<string, string> {
  const token = gatewayToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
