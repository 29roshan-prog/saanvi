import { StreamData, StreamHandlerResult, StreamOP } from "@frejun/teler";
import { remoteWsURL } from "./wsServer";
import { WebSocket } from "ws";
import { AudioProcessor } from "./audioProcessor";
import { configMessage, greetingMessage } from "../core/geminiConfig";
import { markCallLive, touchCall, pushLine } from "../core/callState"; // +++ added

const sendToGemini = (message: object) => {
    if (remoteWsURL.readyState === WebSocket.OPEN) {
        remoteWsURL.send(JSON.stringify(message));
    }
};

let isConfSent = false;
export const resetConf = () => { isConfSent = false; greetingHoldUntil = 0; markCallLive(); }; // +++ added markCallLive()

let transcriptBuffer: string[] = [];
export const getTranscript = () => transcriptBuffer.join('\n');
export const resetTranscript = () => { transcriptBuffer = []; };

// Hold caller audio for a moment right after config so the greeting isn't
// interrupted by the caller's "hello".
let greetingHoldUntil = 0;

// ---- Barge-in guard (echo / noise gate) ----
// While Saanvi is talking, her own voice echoes back on the phone line and the line
// has background noise. Gemini heard that as "caller started talking" and cut her off.
// So while she's speaking, caller audio quieter than BARGE_IN_RMS is replaced with
// silence. A real person talking over her is louder than that and still interrupts.
const BARGE_IN_RMS = Number(process.env.BARGE_IN_RMS) || 0.02;  // ~-34 dBFS; raise if she still cuts off, lower if callers can't interrupt
const GATE_HANGOVER_MS = 700;   // once real speech is detected, let it all through for this long
let playbackEndsAt = 0;         // estimated time Saanvi's queued audio finishes playing
let botSpeakingUntil = 0;       // playbackEndsAt + echo tail
let gateOpenUntil = 0;

const rmsOf = (pcm: Buffer): number => {
    const n = pcm.length >> 1;
    if (!n) return 0;
    let ss = 0;
    for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2) / 32768; ss += v * v; }
    return Math.sqrt(ss / n);
};

/** Returns the caller audio to send to Gemini (unchanged, or silence while Saanvi talks over quiet noise). */
const gateCallerAudio = (b64: string): string => {
    const now = Date.now();
    if (now >= botSpeakingUntil) return b64;          // Saanvi silent: pass everything
    const pcm = Buffer.from(b64, 'base64');
    if (rmsOf(pcm) >= BARGE_IN_RMS) gateOpenUntil = now + GATE_HANGOVER_MS;
    if (now < gateOpenUntil) return b64;              // real speech: let the caller interrupt
    return Buffer.alloc(pcm.length).toString('base64'); // echo / noise: send silence
};

// ---- Caller audio (FreJun -> Gemini): forward 16k PCM ----
export const callStreamHandler = () => {
    const handler = async (message: StreamData): Promise<StreamHandlerResult> => {
        try {
            if (typeof message === "string") {
                const data = JSON.parse(message);
                if (remoteWsURL.readyState === WebSocket.OPEN && data["type"] === "audio") {
                    touchCall(); // +++ added: keep the call marked 'live' while caller audio flows
                    if (greetingHoldUntil && Date.now() < greetingHoldUntil) {
                        return ['', StreamOP.PASS];
                    }
                    const wsPayload = {
                        realtimeInput: {
                            audio: {
                                data: gateCallerAudio(data["data"]["audio_b64"]),
                                mimeType: 'audio/pcm;rate=16000'
                            }
                        }
                    };
                    return [JSON.stringify(wsPayload), StreamOP.RELAY];
                } else if (!isConfSent) {
                    console.log('Configuration sent');
                    isConfSent = true;
                    greetingHoldUntil = Date.now() + 1500;
                    return [configMessage, StreamOP.RELAY];
                }
            }
            return ['', StreamOP.PASS];
        } catch (err) {
            console.log("Error in call stream handler", err);
            return ['', StreamOP.PASS];
        }
    };
    return handler;
};

// ---- Gemini audio (Gemini -> FreJun): buffer, resample 24k -> 16k ----
// AUDIO_DEBUG=1 -> writes debug-audio/<time>-gemini-24k.wav (exactly what Gemini sent)
// and debug-audio/<time>-phone-16k.wav (exactly what we sent to FreJun) for each call.
// Listen to both: if the 24k file already sounds robotic, the cause is the model/voice/prompt;
// if only the 16k file does, it's our processing; if both sound fine, it's the phone line.
const AUDIO_DEBUG = process.env.AUDIO_DEBUG === '1';
let dbgRaw: Buffer[] = [];
let dbgOut: Buffer[] = [];
const wavHeader = (dataLen: number, rate: number) => {
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + dataLen, 4); h.write('WAVE', 8);
    h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(dataLen, 40);
    return h;
};
const saveDebugAudio = () => {
    if (!AUDIO_DEBUG || (dbgRaw.length === 0 && dbgOut.length === 0)) return;
    const fs = require('fs') as typeof import('fs');
    fs.mkdirSync('debug-audio', { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const raw = Buffer.concat(dbgRaw), out = Buffer.concat(dbgOut);
    fs.writeFileSync(`debug-audio/${stamp}-gemini-24k.wav`, Buffer.concat([wavHeader(raw.length, 24000), raw]));
    const outRate = Number(process.env.OUTBOUND_SAMPLE_RATE) === 16000 ? 16000 : 8000;
    fs.writeFileSync(`debug-audio/${stamp}-phone-${outRate / 1000}k.wav`, Buffer.concat([wavHeader(out.length, outRate), out]));
    console.log(`[audio-debug] saved debug-audio/${stamp}-*.wav`);
    dbgRaw = []; dbgOut = [];
};

// The remote handler is created once and shared by every call, so its state
// must be cleared when a new call connects (called from wsServer.ts).
let resetRemoteState: () => void = () => {};
export const resetRemoteAudio = () => { saveDebugAudio(); resetRemoteState(); };

export const remoteStreamHandler = () => {
    let chunk_id = 1;
    const messageBuffer: Buffer[] = [];
    const audioProcessor = new AudioProcessor();
    resetRemoteState = () => {
        messageBuffer.length = 0; audioProcessor.reset(); chunk_id = 1;
        playbackEndsAt = 0; botSpeakingUntil = 0; gateOpenUntil = 0;
    };

    function _flush_buffer() {
        const audioData = Buffer.concat(messageBuffer);
        const resampledAudio = audioProcessor.downsample(audioData);
        if (AUDIO_DEBUG) { dbgRaw.push(audioData); dbgOut.push(resampledAudio); }
        // Gemini audio is 24 kHz 16-bit: bytes / 48 = ms of speech now queued for playback.
        const ms = audioData.length / 48;
        playbackEndsAt = Math.max(Date.now(), playbackEndsAt) + ms;
        botSpeakingUntil = playbackEndsAt + 300; // +300 ms for line delay / echo tail
        const payload = JSON.stringify({
            "type": "audio",
            "audio_b64": resampledAudio.toString('base64'),
            "chunk_id": chunk_id++,
        });
        messageBuffer.length = 0;
        return payload;
    }

    const handler = async (data: StreamData): Promise<StreamHandlerResult> => {
        try {
            const message = data.toString('utf-8');
            if (typeof message === "string") {
                const parsed = JSON.parse(message);
                if (parsed?.setupComplete) {
                    console.log("Gemini configuration set");
                    sendToGemini(greetingMessage);
                }
                if (parsed?.serverContent) {
                    const serverContent = parsed.serverContent;

                    if (serverContent?.inputTranscription?.text) {
                        transcriptBuffer.push('CALLER: ' + serverContent.inputTranscription.text);
                        pushLine('CALLER: ' + serverContent.inputTranscription.text); // +++ added
                    }
                    if (serverContent?.outputTranscription?.text) {
                        transcriptBuffer.push('SAANVI: ' + serverContent.outputTranscription.text);
                        pushLine('SAANVI: ' + serverContent.outputTranscription.text); // +++ added
                    }

                    // Interruption first: drop any audio in this same event too.
                    if (serverContent?.interrupted) {
                        // Caller barged in: drop everything queued and tell Teler to
                        // flush its playback buffer, so Saanvi goes silent instantly.
                        console.debug("Interrupted by caller — clearing playback..");
                        messageBuffer.length = 0;
                        playbackEndsAt = 0; botSpeakingUntil = 0; // playback cleared: she's no longer talking
                        audioProcessor.reset(); // +++ so the cut-off word's tail doesn't bleed into the next reply
                        return [JSON.stringify({ "type": "clear" }), StreamOP.RELAY];
                    }

                    // Gemini 3.1 Live can put audio AND generationComplete/turnComplete in the
                    // SAME event. The old if/else-if skipped the final flush in that case, so the
                    // last words of a reply were held back and played glued to the next reply.
                    if (serverContent?.modelTurn?.parts) {
                        for (const part of serverContent.modelTurn.parts) {
                            if (part.inlineData?.data) {
                                messageBuffer.push(Buffer.from(part.inlineData.data, 'base64'));
                            }
                        }
                    }
                    const turnDone = serverContent?.generationComplete || serverContent?.turnComplete;
                    if (turnDone) console.debug("Agent generation completed..");
                    if (messageBuffer.length > 0 && (turnDone || messageBuffer.length >= 10)) {
                        return [_flush_buffer(), StreamOP.RELAY];
                    }
                }
            }
            return ['', StreamOP.PASS];
        } catch (err) {
            console.log("Error in remote stream handler", err);
            return ['', StreamOP.PASS];
        }
    };

    return handler;
};
