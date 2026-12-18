/**
 * Smoothing / Blur — a low-pass filter
 */
class BiquadLowPass {
    private b0: number; private b1: number; private b2: number;
    private a1: number; private a2: number;
    private x1: number; private x2: number; private y1: number; private y2: number;

    constructor(sampleRate: number, cutoffFreq: number, Q = Math.SQRT1_2) {
        const w0 = 2 * Math.PI * cutoffFreq / sampleRate;
        const cosW0 = Math.cos(w0);
        const alpha = Math.sin(w0) / (2 * Q);

        const b0 = (1 - cosW0) / 2, b1 = 1 - cosW0, b2 = (1 - cosW0) / 2;
        const a0 = 1 + alpha, a1 = -2 * cosW0, a2 = 1 - alpha;

        this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
        this.a1 = a1 / a0; this.a2 = a2 / a0;
        this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
    }

    process(x0: number): number {
        const y0 = this.b0 * x0 + this.b1 * this.x1 + this.b2 * this.x2
            - this.a1 * this.y1 - this.a2 * this.y2;
        this.x2 = this.x1;
        this.x1 = x0;
        this.y2 = this.y1;
        this.y1 = y0;
        return y0;
    }

    reset(): void {
        this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0;
    }
}

/**
 * Rational resampler: 24000 Hz (Gemini output) -> 16000 Hz (Teler stream).
 * 24000 * L/M = 24000 * 2/3 = 16000.
 * Pipeline per input sample: upsample x2 (zero-stuff, gain L) -> low-pass -> decimate x3.
 * Filter state and decimation phase persist across chunks so streaming stays aligned.
 */
export class AudioProcessor {
    private inputRate: number;
    private outputRate: number;
    private L: number; // upsample factor
    private M: number; // decimate factor
    private filters: BiquadLowPass[];
    private decimPhase: number;

    constructor() {
        this.inputRate = 24000;   // Gemini output sample rate
        this.outputRate = 16000;  // Teler stream sample rate (CallFlow.stream sampleRate: '16k')
        this.L = 2;               // FIX: was 1. 24000 * 2 / 3 = 16000 (was producing 8000 Hz)
        this.M = 3;               // 24000 * 2 / 3 = 16000

        const operatingRate = this.inputRate * this.L; // 48000 Hz
        // Cutoff below output Nyquist (8000 Hz) to kill both imaging and aliasing.
        const cutoff = (this.outputRate / 2) * 0.9;    // ~7200 Hz

        // 4 cascaded biquads = steeper roll-off
        this.filters = [1, 2, 3, 4].map(() => new BiquadLowPass(operatingRate, cutoff));

        this.decimPhase = 0;
    }

    // Clear filter memory + phase. Call on interruption / new call so a cut-off
    // word's tail doesn't bleed into the next utterance.
    reset(): void {
        for (const f of this.filters) f.reset();
        this.decimPhase = 0;
    }

    // Name kept as downsample() so streamHandlers.ts needs no change.
    downsample(audioData: Buffer): Buffer {
        // Alignment-safe read: Buffer.concat can land on an odd byteOffset, and
        // `new Int16Array(buf.buffer, buf.byteOffset, …)` throws on odd offsets.
        // That throw was being swallowed upstream and dropping audio (gaps/breaks).
        const n = audioData.length >> 1; // number of 16-bit samples
        const out: number[] = [];

        for (let i = 0; i < n; i++) {
            const s = audioData.readInt16LE(i * 2) / 32768; // Int16 -> Float (-1..1)

            // Upsample by L via zero-stuffing; scale non-zero sample by L to keep level.
            for (let p = 0; p < this.L; p++) {
                let v = (p === 0) ? s * this.L : 0;

                for (const f of this.filters) v = f.process(v);

                if (this.decimPhase === 0) {
                    const clamped = Math.max(-1, Math.min(1, v));
                    out.push(Math.round(clamped * 32767));
                }
                this.decimPhase = (this.decimPhase + 1) % this.M;
            }
        }

        const outInt16 = Int16Array.from(out);
        return Buffer.from(outInt16.buffer, outInt16.byteOffset, outInt16.byteLength);
    }
}
