/**
 * High-quality streaming resampler: 24000 Hz (Gemini output) -> 16000 Hz (Teler stream).
 *
 * Ratio = 2/3, done as upsample x2 (zero-stuff) -> linear-phase low-pass FIR -> decimate x3,
 * all at a 48000 Hz operating rate.
 *
 * Why FIR (not IIR biquads): a windowed-sinc FIR is linear phase, so it does not
 * smear speech transients the way a cascade of IIR biquads does. IIR cascades also
 * overshoot on loud input and hit the output clamp, which produces a metallic /
 * "robotic" timbre. This filter has controlled overshoot and a little headroom.
 *
 * The FIR delay line and the decimation phase persist across chunks, so streaming
 * audio stays continuous and aligned (no clicks at chunk boundaries).
 */
export class AudioProcessor {
    private readonly inputRate = 24000;
    // FreJun PLAYS outbound audio at 8 kHz. Sending 16 kHz made Saanvi play at half
    // speed, an octave too low (measured ~85-95 Hz pitch on a call) = deep, slow, robotic.
    // Override with OUTBOUND_SAMPLE_RATE=16000 only if FreJun confirms 16k playback.
    private readonly outputRate = Number(process.env.OUTBOUND_SAMPLE_RATE) === 16000 ? 16000 : 8000;
    private readonly L = this.outputRate === 16000 ? 2 : 1; // upsample factor
    private readonly M = 3;                                  // 24000*L/3 = outputRate
    private readonly headroom = 0.98; // guard against clamp distortion on loud peaks

    private readonly coeffs: Float64Array;
    private readonly N: number;        // number of taps
    private readonly hist: Float64Array; // circular delay line at the 48 kHz operating rate
    private pos = 0;
    private opIndex = 0;   // running index of operating-rate samples (for decimation phase)

    constructor() {
        const opRate = this.inputRate * this.L;              // 48000 (16k out) or 24000 (8k out)
        const cutoff = this.outputRate === 16000 ? 7000 : 3500; // below output Nyquist
        const taps = this.outputRate === 16000 ? 127 : 161;
        this.coeffs = AudioProcessor.designLowpass(opRate, cutoff, taps, this.L);
        this.N = this.coeffs.length;
        this.hist = new Float64Array(this.N);
    }

    /** Windowed-sinc low-pass. DC gain is set to L to compensate zero-stuffing. */
    private static designLowpass(fs: number, fc: number, taps: number, dcGain: number): Float64Array {
        const N = taps % 2 === 0 ? taps + 1 : taps; // odd -> exact symmetry / integer group delay
        const c = (N - 1) / 2;
        const h = new Float64Array(N);
        const wc = 2 * Math.PI * (fc / fs);
        let sum = 0;
        for (let n = 0; n < N; n++) {
            const k = n - c;
            const sinc = k === 0 ? wc / Math.PI : Math.sin(wc * k) / (Math.PI * k);
            // Blackman window — strong stopband, low ripple.
            const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / (N - 1)) + 0.08 * Math.cos((4 * Math.PI * n) / (N - 1));
            h[n] = sinc * w;
            sum += h[n];
        }
        const g = dcGain / sum; // normalize DC gain to L
        for (let n = 0; n < N; n++) h[n] *= g;
        return h;
    }

    private push(x: number): void {
        this.hist[this.pos] = x;
        this.pos = (this.pos + 1) % this.N;
    }

    private dot(): number {
        // Convolve coeffs with the delay line (newest sample is at pos-1).
        let acc = 0;
        let idx = (this.pos - 1 + this.N) % this.N;
        for (let k = 0; k < this.N; k++) {
            acc += this.coeffs[k] * this.hist[idx];
            idx = (idx - 1 + this.N) % this.N;
        }
        return acc;
    }

    /** Clear filter memory + phase (call on interruption / new call). */
    reset(): void {
        this.hist.fill(0);
        this.pos = 0;
        this.opIndex = 0;
    }

    // Name kept as downsample() so streamHandlers.ts needs no change.
    downsample(audioData: Buffer): Buffer {
        // Alignment-safe read: Buffer.concat can land on an odd byteOffset and
        // `new Int16Array(buf.buffer, buf.byteOffset, …)` throws on odd offsets.
        const n = audioData.length >> 1; // 16-bit sample count
        const out: number[] = [];

        for (let i = 0; i < n; i++) {
            const s = audioData.readInt16LE(i * 2) / 32768; // Int16 -> Float (-1..1)

            for (let p = 0; p < this.L; p++) {
                this.push(p === 0 ? s : 0); // zero-stuff upsample (gain is baked into the filter)

                if (this.opIndex % this.M === 0) {
                    let v = this.dot() * this.headroom;
                    if (v > 1) v = 1; else if (v < -1) v = -1;
                    out.push(Math.round(v * 32767));
                }
                this.opIndex++;
            }
        }

        const outInt16 = Int16Array.from(out);
        return Buffer.from(outInt16.buffer, outInt16.byteOffset, outInt16.byteLength);
    }
}
