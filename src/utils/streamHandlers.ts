import { StreamData, StreamHandlerResult, StreamOP } from "@frejun/teler";
import { remoteWsURL } from "./wsServer";
import { WebSocket } from "ws";
import { AudioProcessor } from "./audioProcessor";
import { buildConfigMessage, buildGreetingMessage, normalizeAgent, DEFAULT_AGENT, AgentId } from "../core/geminiConfig";
import { getCallAgent } from "../core/callState";
import { markCallLive, touchCall, pushLine } from "../core/callState"; // +++ added

const sendToGemini = (message: object) => {
    if (remoteWsURL.readyState === WebSocket.OPEN) {
        remoteWsURL.send(JSON.stringify(message));
    }
};

let isConfSent = false;
let currentAgent: AgentId = DEFAULT_AGENT; // agent of the call in progress
const markGreetingDone = () => {
    if (greetingDone || !greetingHoldUntil) return;
    greetingDone = true;
    const wait = Math.max(0, botSpeakingUntil - Date.now());
    console.log(`[timing] greeting generated, ${sinceStart()} - ears open in ~${wait} ms (when it finishes playing)`);
};
// Timing of the call start, logged so you can see where pickup delay comes from.
let callT0 = 0;
let greetingLogged = false;
const sinceStart = () => `${Date.now() - callT0} ms after pickup`;
export const resetConf = () => {
    isConfSent = false; greetingHoldUntil = 0; greetingDone = false; earsLatched = false; markCallLive();
    callT0 = Date.now(); greetingLogged = false;
};

let transcriptBuffer: string[] = [];
export const getTranscript = () => transcriptBuffer.join('\n');
export const resetTranscript = () => { transcriptBuffer = []; };

// "Ears closed" during the greeting: caller audio is NOT sent to Gemini until
// Saanvi's greeting has been fully generated AND has finished playing on the
// phone. So an early "hello" can't interrupt or stall her greeting.
// Safety cap: ears open after GREETING_MAX_MS even if the greeting never came.
const GREETING_MAX_MS = 15000;
let greetingHoldUntil = 0;   // safety cap time
let greetingDone = false;    // greeting fully generated
let earsLatched = false;     // once open, they stay open for the rest of the call
const earsOpen = (now: number): boolean => {
    if (earsLatched) return true;
    if (now >= greetingHoldUntil || (greetingDone && now >= botSpeakingUntil)) {
        earsLatched = true;
        console.log(`[timing] ears open (greeting finished), ${sinceStart()}`);
    }
    return earsLatched;
};

// ---- Barge-in guard (echo / noise filter) ----
// Only active WHILE SAANVI IS TALKING. Her echo and line noise used to reach Gemini
// and stop her mid-sentence. Now, while she talks, caller audio is HELD (not sent,
// not muted) in a short buffer. If the caller keeps talking for BARGE_IN_MIN_MS, the
// whole held phrase - including its first word - is sent at once and she stops.
// Short noise, clicks, echo and quick "hmm"/"ok" are dropped instead.
// When Saanvi is silent, every bit of caller audio is passed straight through.
const SAMPLE_RATE_IN = 16000;
const BARGE_IN_RMS = Number(process.env.BARGE_IN_RMS) || 0.01;        // loudness that counts as speech (~-40 dBFS)
const BARGE_IN_MIN_MS = Number(process.env.BARGE_IN_MIN_MS) || 250;   // speech must last this long to interrupt
const HOLD_MAX_MS = 600;        // how much caller audio we keep while deciding
const GATE_HANGOVER_MS = 1200;  // once the caller is interrupting, pass everything for this long
let playbackEndsAt = 0;         // estimated time Saanvi's queued audio finishes playing
let botSpeakingUntil = 0;       // playbackEndsAt + echo tail
let gateOpenUntil = 0;
let held: Buffer[] = [];        // caller audio held while Saanvi talks
let heldMs = 0;
let loudMs = 0;                 // speech-level audio inside the held window

const rmsOf = (pcm: Buffer): number => {
    const n = pcm.length >> 1;
    if (!n) return 0;
    let ss = 0;
    for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2) / 32768; ss += v * v; }
    return Math.sqrt(ss / n);
};
const msOf = (pcm: Buffer) => (pcm.length / 2) / SAMPLE_RATE_IN * 1000;
const clearHeld = () => { held = []; heldMs = 0; loudMs = 0; };
const releaseHeld = (extra?: Buffer): string => {
    const out = Buffer.concat(extra ? [...held, extra] : held);
    clearHeld();
    return out.toString('base64');
};

/** Returns base64 audio to send to Gemini now, or null to send nothing for this chunk. */
const gateCallerAudio = (b64: string): string | null => {
    const now = Date.now();
    const pcm = Buffer.from(b64, 'base64');
    const loud = rmsOf(pcm) >= BARGE_IN_RMS;

    // Saanvi silent, or caller already interrupting: pass through (plus anything held).
    if (now >= botSpeakingUntil || now < gateOpenUntil) {
        if (loud) gateOpenUntil = Math.max(gateOpenUntil, now + GATE_HANGOVER_MS);
        return held.length ? releaseHeld(pcm) : b64;
    }

    // Saanvi talking: hold the audio and decide.
    held.push(pcm); heldMs += msOf(pcm);
    loudMs = loud ? loudMs + msOf(pcm) : Math.max(0, loudMs - msOf(pcm) / 2);
    while (heldMs > HOLD_MAX_MS && held.length > 1) { heldMs -= msOf(held.shift()!); }

    if (loudMs >= BARGE_IN_MIN_MS) {            // sustained speech: real interruption
        gateOpenUntil = now + GATE_HANGOVER_MS;
        return releaseHeld();
    }
    return null;                                 // echo / noise / short "hmm": not sent
};

// ---- Caller audio (FreJun -> Gemini): forward 16k PCM ----
export const callStreamHandler = () => {
    const handler = async (message: StreamData): Promise<StreamHandlerResult> => {
        try {
            if (typeof message === "string") {
                const data = JSON.parse(message);
                if (remoteWsURL.readyState === WebSocket.OPEN && data["type"] === "audio") {
                    touchCall(); // +++ added: keep the call marked 'live' while caller audio flows
                    if (greetingHoldUntil && !earsOpen(Date.now())) {
                        return ['', StreamOP.PASS]; // ears closed until the greeting finishes
                    }
                    const audioOut = gateCallerAudio(data["data"]["audio_b64"]);
                    if (audioOut === null) return ['', StreamOP.PASS];
                    const wsPayload = {
                        realtimeInput: {
                            audio: {
                                data: audioOut,
                                mimeType: 'audio/pcm;rate=16000'
                            }
                        }
                    };
                    return [JSON.stringify(wsPayload), StreamOP.RELAY];
                } else if (!isConfSent) {
                    console.log(`[timing] config sent to Gemini, ${sinceStart()}`);
                    isConfSent = true;
                    greetingHoldUntil = Date.now() + GREETING_MAX_MS; greetingDone = false; earsLatched = false;
                    currentAgent = normalizeAgent(getCallAgent()) ?? DEFAULT_AGENT;
                    console.log(`[agent] this call uses: ${currentAgent}`);
                    return [buildConfigMessage(currentAgent), StreamOP.RELAY];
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
        messageBuffer.length = 0; audioProcessor.reset(); chunk_id = 1; replyStarted = false;
        playbackEndsAt = 0; botSpeakingUntil = 0; gateOpenUntil = 0; clearHeld();
    };

    // Send audio as soon as it arrives instead of waiting for 10 Gemini chunks:
    // the first audio of each reply goes out immediately, then ~100 ms pieces.
    const FLUSH_BYTES = 24000 * 2 * 0.1; // 100 ms of 24 kHz 16-bit audio
    let replyStarted = false;            // has this reply already started playing?
    const bufferedBytes = () => messageBuffer.reduce((n, b) => n + b.length, 0);

    function _flush_buffer() {
        if (!greetingLogged && messageBuffer.length) {
            greetingLogged = true;
            console.log(`[timing] first Saanvi audio sent to caller, ${sinceStart()}`);
        }
        replyStarted = true;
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
                    console.log(`[timing] Gemini ready, ${sinceStart()}`);
                    console.log("Gemini configuration set");
                    sendToGemini(buildGreetingMessage(currentAgent));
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
                        replyStarted = false;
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
                    if (messageBuffer.length > 0 && (turnDone || !replyStarted || bufferedBytes() >= FLUSH_BYTES)) {
                        const out = _flush_buffer();
                        if (turnDone) replyStarted = false; // next reply starts immediately again
                        if (turnDone) markGreetingDone();
                        return [out, StreamOP.RELAY];
                    }
                    if (turnDone) { replyStarted = false; markGreetingDone(); }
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
