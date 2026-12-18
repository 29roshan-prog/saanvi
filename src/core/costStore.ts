// Per-call cost tracking for the dashboard.
// - Costs are measured by OUR OWN call timer (pickup -> hang-up), so they work even
//   if FreJun's webhook never arrives or has a different shape.
// - Saved to disk (COSTS_FILE, default data/costs.json) so a restart doesn't reset to Rs 0.
//   On Railway, add a Volume mounted at /app/data or it is still wiped on every redeploy.
// Imports only Node built-ins, so it cannot create an import cycle.
import fs from 'fs';
import path from 'path';

const FREJUN_PER_MIN = Number(process.env.FREJUN_RATE_PER_MIN) || 0.30;
const GEMINI_PER_MIN = Number(process.env.GEMINI_RATE_PER_MIN) || 15;
const COSTS_FILE = process.env.COSTS_FILE || path.resolve('data', 'costs.json');

export interface CallCost {
  callId: string;
  to: string;
  durationSec: number;
  durationMin: number;
  frejunCost: number;
  geminiCost: number;
  total: number;
  t: number;
}

const load = (): CallCost[] => {
  try { return JSON.parse(fs.readFileSync(COSTS_FILE, 'utf8')) as CallCost[]; } catch { return []; }
};
const save = () => {
  try {
    fs.mkdirSync(path.dirname(COSTS_FILE), { recursive: true });
    fs.writeFileSync(COSTS_FILE, JSON.stringify(CALL_COSTS));
  } catch (e) { console.log('[COST] could not save', e); }
};

export const CALL_COSTS: CallCost[] = load(); // newest first
console.log(`[COST] loaded ${CALL_COSTS.length} calls from ${COSTS_FILE}`);

const price = (durationSec: number) => {
  const durationMin = durationSec / 60;
  const frejunCost = +(durationMin * FREJUN_PER_MIN).toFixed(2);
  const geminiCost = +(durationMin * GEMINI_PER_MIN).toFixed(2);
  return { durationMin: +durationMin.toFixed(2), frejunCost, geminiCost, total: +(frejunCost + geminiCost).toFixed(2) };
};

export function recordCall(callId: string, to: string, durationSec: number) {
  durationSec = Math.max(0, Math.round(durationSec));
  const rec: CallCost = { callId, to, durationSec, ...price(durationSec), t: Date.now() };
  CALL_COSTS.unshift(rec);
  if (CALL_COSTS.length > 500) CALL_COSTS.pop();
  save();
  console.log(`[COST] call ${callId || '(no id)'} ${durationSec}s = Rs ${rec.total} (FreJun ${rec.frejunCost} + Gemini ${rec.geminiCost})`);
  return rec;
}

/**
 * FreJun's call.completed webhook. If our timer already recorded this call in the
 * last 2 minutes, just attach the call id / number (no double counting). Otherwise
 * record it from the webhook's duration.
 */
export function recordFromWebhook(callId: string, to: string, durationSec: number) {
  const last = CALL_COSTS[0];
  if (last && !last.callId && Date.now() - last.t < 120_000) {
    last.callId = callId || last.callId;
    last.to = last.to || to;
    save();
    return last;
  }
  if (CALL_COSTS.some((c) => callId && c.callId === callId)) return null; // duplicate webhook
  if (durationSec > 0) return recordCall(callId, to, durationSec);
  return null; // not answered: nothing to bill
}

export function getCosts() {
  const totalSpent = CALL_COSTS.reduce((s, c) => s + c.total, 0);
  const totalSec = CALL_COSTS.reduce((s, c) => s + c.durationSec, 0);
  return {
    rates: { frejunPerMin: FREJUN_PER_MIN, geminiPerMin: GEMINI_PER_MIN },
    totalSpent: +totalSpent.toFixed(2),
    totalSec,
    calls: CALL_COSTS,
  };
}
