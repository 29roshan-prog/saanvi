import { StreamData, StreamHandlerResult, StreamOP } from "@frejun/teler";
import { remoteWsURL } from "./wsServer";
import { WebSocket } from "ws";
import { AudioProcessor } from "./audioProcessor";
import { configMessage, greetingMessage } from "../core/geminiConfig";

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

// +++ added: live call state for the frontend /live-transcript endpoint
type CallStatus = 'idle' | 'live' | 'ended';
let callStatus: CallStatus = 'idle';
let lastActivityAt = 0;
const IDLE_END_MS = 6000; // no caller audio for 6s => call treated as ended

export const markCallLive = () => { transcriptBuffer = []; callStatus = 'live'; lastActivityAt = Date.now(); };
export const markCallEnded = () => { callStatus = 'ended'; };
export const touchCall = () => { lastActivityAt = Date.now(); };
export const getCallState = () => {
    if (callStatus === 'live' && lastActivityAt && Date.now() - lastActivityAt > IDLE_END_MS) callStatus = 'ended';
    return { status: callStatus, lines: transcriptBuffer };
};
// +++ end added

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
export const remoteStreamHandler = () => {
    let chunk_id = 1;
    const messageBuffer: Buffer[] = [];
    const audioProcessor = new AudioProcessor();

    function _flush_buffer() {
        const audioData = Buffer.concat(messageBuffer);
        const resampledAudio = audioProcessor.downsample(audioData);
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

                    if (serverContent?.inputTranscription?.text) transcriptBuffer.push('CALLER: ' + serverContent.inputTranscription.text);
                    if (serverContent?.outputTranscription?.text) transcriptBuffer.push('SAANVI: ' + serverContent.outputTranscription.text);

                    if (serverContent?.modelTurn?.parts) {
                        for (const part of serverContent.modelTurn.parts) {
                            if (part.inlineData) {
                                messageBuffer.push(Buffer.from(part.inlineData.data, 'base64'));
                            }
                        }
                        if (messageBuffer.length >= 10) {
                            return [_flush_buffer(), StreamOP.RELAY];
                        }
                    } else if (serverContent?.interrupted) {
                        console.debug("Interrupted, clear buffer..");
                        messageBuffer.length = 0;
                        return [JSON.stringify({ "type": "clear" }), StreamOP.RELAY];
                    } else if (serverContent?.generationComplete || serverContent?.turnComplete) {
                        console.debug("Agent generation completed..");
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
