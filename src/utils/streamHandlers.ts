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
                                data: data["data"]["audio_b64"],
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
    resetRemoteState = () => { messageBuffer.length = 0; audioProcessor.reset(); chunk_id = 1; };

    function _flush_buffer() {
        const audioData = Buffer.concat(messageBuffer);
        const resampledAudio = audioProcessor.downsample(audioData);
        if (AUDIO_DEBUG) { dbgRaw.push(audioData); dbgOut.push(resampledAudio); }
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
