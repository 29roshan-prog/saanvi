// src/core/callState.ts
// Call-state store. Imports only costStore (which imports only Node built-ins),
// so there is no import cycle with systemRouter / streamHandlers / wsServer.
import { recordCall } from './costStore';

type CallStatus = 'idle' | 'live' | 'ended';

let callStatus: CallStatus = 'idle';
let lastActivityAt = 0;
let lines: string[] = [];
let startedAt = 0;   // when the caller picked up (media stream connected)
let endedAt = 0;     // when the call ended
let endCount = 0;    // goes up on every end, so the UI can tell "this call ended" (incl. no-answer)
let dialedNumber = ''; // number of the call being placed, for the cost log
let callAgent = '';    // agent chosen for the call being placed ('' = server default)

const IDLE_END_MS = 6000; // no caller audio for 6s => call treated as ended

const end = (at: number) => {
    const wasLive = callStatus === 'live';
    callStatus = 'ended'; endedAt = at; endCount++;
    // Bill the call from our own timer the moment it ends (once per call).
    if (wasLive && startedAt) recordCall('', dialedNumber, (at - startedAt) / 1000);
};

export const setDialedNumber = (n: string) => { dialedNumber = n; };
export const setCallAgent = (a: string) => { callAgent = a; };
export const getCallAgent = () => callAgent;
export const markCallLive = () => {
    lines = []; callStatus = 'live';
    startedAt = Date.now(); lastActivityAt = startedAt; endedAt = 0;
};
// Called when the media stream closes and on FreJun's call.completed webhook
// (which also fires for calls that were never answered).
export const markCallEnded = () => { end(callStatus === 'live' ? Date.now() : endedAt || Date.now()); };
export const touchCall = () => { lastActivityAt = Date.now(); };
export const pushLine = (line: string) => { lines.push(line); lastActivityAt = Date.now(); };

export const getCallState = () => {
    if (callStatus === 'live' && lastActivityAt && Date.now() - lastActivityAt > IDLE_END_MS) {
        end(lastActivityAt); // the call really stopped when audio stopped
    }
    // serverNow lets the browser compute the timer without trusting its own clock.
    return { status: callStatus, lines, startedAt, endedAt, endCount, agent: callAgent, serverNow: Date.now() };
};
