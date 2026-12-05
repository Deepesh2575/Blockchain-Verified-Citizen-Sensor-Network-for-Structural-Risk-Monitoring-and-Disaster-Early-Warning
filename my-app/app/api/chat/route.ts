import { NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import {
  ADVISORY_NOTICE,
  sanitizeOperatorQuestion,
  sanitizeStructuredTelemetry,
  validateChatReply,
} from "@/lib/llmValidation";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const question = sanitizeOperatorQuestion(body?.prompt);
    if (!question) {
      return NextResponse.json(
        { error: "MISSING_QUESTION", advisoryNotice: ADVISORY_NOTICE, executed: false },
        { status: 400 }
      );
    }

    const rawEvents = Array.isArray(body?.context?.events) ? body.context.events.slice(0, 10) : [];
    const structuredEvents = rawEvents.map((e: unknown) => sanitizeStructuredTelemetry(e));
    const structuredSummary = {
      verifiedEventCount: structuredEvents.length,
      criticalCount: structuredEvents.filter((e: ReturnType<typeof sanitizeStructuredTelemetry>) => e.status === "CRITICAL").length,
      tamperAlertCount: structuredEvents.filter((e: ReturnType<typeof sanitizeStructuredTelemetry>) => e.tamperDetected).length,
      topEvents: structuredEvents.slice(0, 5),
    };

    if (!process.env.GEMINI_API_KEY) {
      return NextResponse.json({
        configured: false,
        simulation: true,
        executed: false,
        advisoryNotice: ADVISORY_NOTICE,
        structuredSummary,
        reply: `Advisory template (GEMINI_API_KEY unset): Observed ${structuredSummary.verifiedEventCount} verified events (${structuredSummary.criticalCount} critical, ${structuredSummary.tamperAlertCount} tamper flags). Review telemetry and confirm any dispatch manually.`,
      });
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const systemPrompt = `You are a strictly advisory emergency operations assistant.
You receive ONLY server-verified numeric and enum telemetry fields (no raw unvalidated device strings):
${JSON.stringify(structuredSummary)}

Answer concisely as an advisory suggestion. NEVER claim to execute real-world actions (such as reserving beds, dispatching aircraft, or triggering contracts).`;

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nOperator question: ${question}` }] }],
    });

    const reply = validateChatReply(response.text);
    return NextResponse.json({
      configured: true,
      simulation: false,
      executed: false,
      advisoryNotice: ADVISORY_NOTICE,
      structuredSummary,
      reply,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Chat advisory error";
    return NextResponse.json(
      { error: `CHAT_ADVISORY_FAILED: ${message}`, executed: false, advisoryNotice: ADVISORY_NOTICE },
      { status: 400 }
    );
  }
}
