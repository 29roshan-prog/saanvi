import { config } from "./config";
import { COMPANIES, findCompany, buildSaanviPrompt, greetingInstruction, Company } from "./agents";

// ============================================================================
// Saanvi's prompt lives in agents/saanvi.ts (shared by every company) and each
// company's script in agents/<company>.ts. This file only holds the Gemini
// connection settings (voice, speech detection) - the same for every company.
//
// The dashboard picks the company per call (initiate-call body: { agent: "vucare" }).
// If a call doesn't say, AGENT in Railway is used (default: skyup).
// ============================================================================
export type AgentId = string;
export const AGENTS: AgentId[] = COMPANIES.map((c) => c.id);
// Tolerates "VuCare", " vucare ", "'vucare'", "vu-care" etc.
export const normalizeAgent = (v: unknown): AgentId | null => {
    const k = String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return findCompany(k) ? k : null;
};
export const DEFAULT_AGENT: AgentId = normalizeAgent(process.env.AGENT) ?? 'skyup';
console.log(`[agent] default agent: ${DEFAULT_AGENT}` + (process.env.AGENT ? ` (AGENT="${process.env.AGENT}")` : ' (AGENT not set)'));
const companyOf = (agent: AgentId): Company => findCompany(agent) ?? findCompany('skyup')!;

export const buildConfigMessage = (agent: AgentId): string => JSON.stringify({
    setup: {
        model: `models/${config.geminiModel}`,
        generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
                languageCode: 'en-IN',
                voiceConfig: {
                    prebuiltVoiceConfig: {
                        voiceName: 'Aoede'
                    }
                }
            }
        },
        systemInstruction: {
            parts: [{ text: buildSaanviPrompt(companyOf(agent)) }]
        },
        realtimeInputConfig: {
            automaticActivityDetection: {
                disabled: false,
                // HIGH = short replies like "Kannada" or "yes" are always heard.
                // False interruptions from echo/noise while Saanvi talks are handled
                // by the barge-in filter in streamHandlers.ts, not here.
                startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
                // LOW = patient about deciding the caller finished, so Saanvi does
                // not cut them off mid-sentence.
                endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
                // Short lead-in so the first word of the caller is kept.
                prefixPaddingMs: 200,
                silenceDurationMs: 500
            },
            // Interrupt Saanvi the moment the caller starts talking.
            activityHandling: "START_OF_ACTIVITY_INTERRUPTS"
        }
    }
});

export const buildGreetingMessage = (agent: AgentId) => ({
    clientContent: {
        turns: [
            {
                role: "user",
                parts: [{ text: greetingInstruction(companyOf(agent)) }]
            }
        ],
        turnComplete: true
    }
});
