import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import {
  ADVISORY_NOTICE,
  sanitizeStructuredTelemetry,
  validateAgentSuggestions,
  type AdvisoryAgentSuggestion,
} from "@/lib/llmValidation";

function buildDeterministicAdvisoryFallback(ctx: ReturnType<typeof sanitizeStructuredTelemetry>): AdvisoryAgentSuggestion[] {
  const highRisk = ctx.finalRiskScore >= 0.75 || ctx.status === "CRITICAL";
  const priority = highRisk ? "CRITICAL" : ctx.finalRiskScore >= 0.45 ? "HIGH" : "LOW";
  const area = ctx.structureId || (ctx.latitude !== null ? `sector (${ctx.latitude.toFixed(3)}, ${ctx.longitude?.toFixed(3)})` : "unlocalized zone");

  return [
    {
      agentRole: "Structural_Inspection",
      priority,
      recommendation: ctx.tamperDetected
        ? `Verify actuator integrity at ${area}; spectral hypothesis test flagged non-physical injection.`
        : `Queue structural engineering review for ${area} (risk ${(ctx.finalRiskScore * 100).toFixed(0)}%, attested peers=${ctx.distinctAttestedDevices}).`,
      advisoryOnly: true,
    },
    {
      agentRole: "Traffic_Routing",
      priority: highRisk ? "HIGH" : "LOW",
      recommendation: `Prepare contingency traffic diversion checklist near ${area} pending human operator confirmation.`,
      advisoryOnly: true,
    },
    {
      agentRole: "Medical_Triage",
      priority: highRisk ? "HIGH" : "LOW",
      recommendation: `Notify standby hospital desk of advisory risk status (${ctx.status}) without reserving beds automatically.`,
      advisoryOnly: true,
    },
    {
      agentRole: "Insurance_Ops",
      priority: highRisk ? "MEDIUM" : "LOW",
      recommendation: `Assemble Merkle proof bundle and multi-oracle threshold checklist before any on-chain trigger submission.`,
      advisoryOnly: true,
    },
  ];
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const ctx = sanitizeStructuredTelemetry(body?.eventData);

    if (!process.env.GEMINI_API_KEY) {
      return NextResponse.json({
        configured: false,
        simulation: true,
        executed: false,
        advisoryNotice: ADVISORY_NOTICE,
        structuredInput: ctx,
        suggestions: buildDeterministicAdvisoryFallback(ctx),
      });
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const prompt = `You are a strictly advisory emergency triage assistant.
Structured verified telemetry summary (numeric/enum fields only, zero raw device strings):
${JSON.stringify(ctx)}

Produce a JSON array of up to 4 advisory suggestions. Do NOT claim that hospital beds were reserved, transactions were submitted, SMS broadcasts were sent, or barriers were moved.
Every item must strictly match:
{
  "agentRole": "Medical_Triage" | "Traffic_Routing" | "Structural_Inspection" | "Insurance_Ops",
  "priority": "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
  "recommendation": string (max 240 chars, advisory wording only)
}`;

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: prompt,
      config: { responseMimeType: "application/json" },
    });

    const parsedJson = JSON.parse(response.text || "[]");
    const suggestions = validateAgentSuggestions(parsedJson);

    return NextResponse.json({
      configured: true,
      simulation: false,
      executed: false,
      advisoryNotice: ADVISORY_NOTICE,
      structuredInput: ctx,
      suggestions,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Validation error";
    return NextResponse.json(
      {
        error: `ADVISORY_GENERATION_FAILED: ${message}`,
        executed: false,
        advisoryNotice: ADVISORY_NOTICE,
      },
      { status: 400 }
    );
  }
}
