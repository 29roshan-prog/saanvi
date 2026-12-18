// Per-call cost tracking for the Gemini dashboard.
const FREJUN_PER_MIN = 0.30;                                   // FreJun telephony (known)
const GEMINI_PER_MIN = Number(process.env.GEMINI_RATE_PER_MIN) || 15; // Gemini rate (configurable)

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

export const CALL_COSTS: CallCost[] = [];

export function recordCall(callId: string, to: string, durationSec: number) {
  const durationMin = durationSec / 60;
  const frejunCost = +(durationMin * FREJUN_PER_MIN).toFixed(2);
  const geminiCost = +(durationMin * GEMINI_PER_MIN).toFixed(2);
  const rec: CallCost = {
    callId, to, durationSec,
    durationMin: +durationMin.toFixed(2),
    frejunCost, geminiCost,
    total: +(frejunCost + geminiCost).toFixed(2),
    t: Date.now(),
  };
  CALL_COSTS.unshift(rec);
  if (CALL_COSTS.length > 100) CALL_COSTS.pop();
  console.log('[COST] call ' + callId + ' ' + durationSec + 's = Rs ' + rec.total + ' (FreJun ' + frejunCost + ' + Gemini ' + geminiCost + ')');
  return rec;
}

export function getCosts() {
  const totalSpent = CALL_COSTS.reduce((s, c) => s + c.total, 0);
  return { rates: { frejunPerMin: FREJUN_PER_MIN, geminiPerMin: GEMINI_PER_MIN }, totalSpent: +totalSpent.toFixed(2), calls: CALL_COSTS };
}
