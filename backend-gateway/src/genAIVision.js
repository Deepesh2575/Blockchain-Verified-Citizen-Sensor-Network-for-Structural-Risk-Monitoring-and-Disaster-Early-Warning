const { GoogleGenAI } = require('@google/genai');
const { z } = require('zod');

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_IMAGE_BYTES = 64;

const VisionAssessmentSchema = z
    .object({
        rubbleType: z.string().min(2).max(200),
        collapsePattern: z.string().min(2).max(200),
        survivabilityIndex: z.string().min(2).max(200),
        logisticsRecommendation: z.string().min(2).max(320),
        hazards: z.array(z.string().min(2).max(160)).max(12),
    })
    .strict();

/**
 * Multimodal structural rubble triage requiring a genuine uploaded image.
 * Never fabricates collapse descriptions from GPS coordinates alone.
 */
async function analyzeRubble({ imageBase64, mimeType, coordinates = null } = {}) {
    if (typeof imageBase64 !== 'string' || typeof mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(mimeType)) {
        return {
            analyzed: false,
            executed: false,
            advisoryNotice: 'AI suggestion, not an executed action',
            reason: 'NO_IMAGE_PROVIDED',
            message: 'Upload a real inspection image (image/jpeg, image/png, or image/webp) to run vision analysis.',
        };
    }

    const stripped = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
    const rawBuf = Buffer.from(stripped, 'base64');
    if (rawBuf.length < MIN_IMAGE_BYTES || rawBuf.length > MAX_IMAGE_BYTES) {
        return {
            analyzed: false,
            executed: false,
            advisoryNotice: 'AI suggestion, not an executed action',
            reason: 'INVALID_IMAGE_SIZE',
            message: `Decoded image must be between ${MIN_IMAGE_BYTES} bytes and 5 MB.`,
        };
    }

    if (!process.env.GEMINI_API_KEY) {
        return {
            analyzed: false,
            simulation: true,
            executed: false,
            advisoryNotice: 'AI suggestion, not an executed action',
            reason: 'GEMINI_API_KEY_NOT_CONFIGURED',
            message: 'Image validated cleanly, but GEMINI_API_KEY is not configured for live multimodal inference.',
            imageBytes: rawBuf.length,
            mimeType,
        };
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const coordNote =
        coordinates && Number.isFinite(Number(coordinates.latitude)) && Number.isFinite(Number(coordinates.longitude))
            ? `Coordinates: (${Number(coordinates.latitude).toFixed(4)}, ${Number(coordinates.longitude).toFixed(4)}).`
            : '';

    const systemPrompt = `You are a structural engineering triage assistant analyzing an uploaded inspection photo.
${coordNote}
Strictly output a JSON object matching:
{
  "rubbleType": string,
  "collapsePattern": string,
  "survivabilityIndex": string,
  "logisticsRecommendation": string (advisory wording only — do not claim equipment was dispatched),
  "hazards": string[]
}
If the image does not show structural damage or rubble, state that honestly in each field.`;

    const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
            {
                role: 'user',
                parts: [
                    { text: systemPrompt },
                    { inlineData: { data: stripped, mimeType } },
                ],
            },
        ],
        config: {
            responseMimeType: 'application/json',
        },
    });

    const parsedJson = JSON.parse(response.text || '{}');
    const validated = VisionAssessmentSchema.parse(parsedJson);

    return {
        analyzed: true,
        simulation: false,
        executed: false,
        advisoryNotice: 'AI suggestion, not an executed action',
        imageBytes: rawBuf.length,
        mimeType,
        ...validated,
    };
}

module.exports = {
    analyzeRubble,
    VisionAssessmentSchema,
    ALLOWED_MIME_TYPES,
};
