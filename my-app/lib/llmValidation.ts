export const ADVISORY_NOTICE = "AI suggestion, not an executed action";

export interface StructuredEventContext {
  latitude: number | null;
  longitude: number | null;
  finalRiskScore: number;
  status: "NORMAL" | "WATCH" | "WARNING" | "CRITICAL" | "UNKNOWN";
  structureId: string | null;
  distinctAttestedDevices: number;
  tamperDetected: boolean;
  estimatedModalFreqHz: number | null;
}

export interface AdvisoryAgentSuggestion {
  agentRole: "Medical_Triage" | "Traffic_Routing" | "Structural_Inspection" | "Insurance_Ops";
  priority: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  recommendation: string;
  advisoryOnly: true;
}

const VALID_STATUSES = new Set(["NORMAL", "WATCH", "WARNING", "CRITICAL"]);
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_ROLES = new Set(["Medical_Triage", "Traffic_Routing", "Structural_Inspection", "Insurance_Ops"]);
const VALID_PRIORITIES = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

const clampNum = (v: unknown, min: number, max: number, fallback: number | null): number | null => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};

/**
 * Strips any raw/freeform device-supplied strings and returns strictly typed, bounded numeric/enum telemetry.
 */
export function sanitizeStructuredTelemetry(raw: unknown): StructuredEventContext {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const consensus =
    obj.consensus && typeof obj.consensus === "object" ? (obj.consensus as Record<string, unknown>) : {};
  const twin =
    obj.twinAssessment && typeof obj.twinAssessment === "object"
      ? (obj.twinAssessment as Record<string, unknown>)
      : {};
  const oma =
    twin.crowdOma && typeof twin.crowdOma === "object" ? (twin.crowdOma as Record<string, unknown>) : {};

  const statusRaw = typeof obj.status === "string" ? obj.status.toUpperCase() : "UNKNOWN";
  const status = (VALID_STATUSES.has(statusRaw) ? statusRaw : "UNKNOWN") as StructuredEventContext["status"];

  const rawStruct = obj.structureId ?? twin.structureId;
  const structureId =
    typeof rawStruct === "string" && SAFE_ID_REGEX.test(rawStruct) ? rawStruct : null;

  return {
    latitude: clampNum(obj.latitude, -90, 90, null),
    longitude: clampNum(obj.longitude, -180, 180, null),
    finalRiskScore: clampNum(obj.finalRiskScore, 0, 1, 0) ?? 0,
    status,
    structureId,
    distinctAttestedDevices: Math.max(
      0,
      Math.min(10000, Math.trunc(Number(consensus.distinctAttestedDevices ?? 0) || 0))
    ),
    tamperDetected: twin.tamperDetected === true,
    estimatedModalFreqHz: clampNum(oma.estimatedModalFreqHz, 0.05, 100, null),
  };
}

export function sanitizeOperatorQuestion(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

const FORBIDDEN_CLAIM_PATTERNS = [
  /beds?\s+reserved/i,
  /tx\s+0x[a-f0-9]+\s+submitted/i,
  /successfully\s+disbursed/i,
  /evacuation\s+sms\s+sent/i,
];

export function containsForbiddenExecutionClaim(text: string): boolean {
  return FORBIDDEN_CLAIM_PATTERNS.some((re) => re.test(text));
}

export function validateAgentSuggestions(raw: unknown): AdvisoryAgentSuggestion[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) {
    throw new Error("Invalid agent suggestion array count");
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object") {
      throw new Error("Suggestion entry must be an object");
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.agentRole !== "string" || !VALID_ROLES.has(obj.agentRole)) {
      throw new Error("Invalid agentRole");
    }
    if (typeof obj.priority !== "string" || !VALID_PRIORITIES.has(obj.priority)) {
      throw new Error("Invalid priority");
    }
    if (typeof obj.recommendation !== "string" || obj.recommendation.trim().length < 8 || obj.recommendation.length > 320) {
      throw new Error("Invalid recommendation string");
    }
    if (containsForbiddenExecutionClaim(obj.recommendation)) {
      throw new Error("Forbidden real-world execution claim in suggestion");
    }
    return {
      agentRole: obj.agentRole as AdvisoryAgentSuggestion["agentRole"],
      priority: obj.priority as AdvisoryAgentSuggestion["priority"],
      recommendation: obj.recommendation.trim(),
      advisoryOnly: true,
    };
  });
}

export function validateChatReply(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Empty model reply");
  }
  const cleaned = raw.trim().slice(0, 1200);
  if (containsForbiddenExecutionClaim(cleaned)) {
    throw new Error("Model reply contained forbidden real-world execution claim");
  }
  return cleaned;
}
