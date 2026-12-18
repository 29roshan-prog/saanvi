// src/core/callState.ts
// Standalone call-state store. Imports NOTHING, so it cannot create an
// import cycle between systemRouter <-> streamHandlers <-> wsServer.

type CallStatus = 'idle' | 'live' | 'ended';

let callStatus: CallStatus = 'idle';
let lastActivityAt = 0;
let lines: string[] = [];
let startedAt = 0;   // when the caller picked up (media stream connected)
let endedAt = 0;     // when the call ended
let endCount = 0;    // goes up on every end, so the UI can tell "this call ended" (incl. no-answer)

const IDLE_END_MS = 6000; // no caller audio for 6s => call treated as ended

const end = (at: number) => { callStatus = 'ended'; endedAt = at; endCount++; };

export const markCallLive = () => {
    lines = []; callStatus = 'live';
    startedAt = Date.now(); lastActivityAt = startedAt; endedAt = 0;
};
// FreJun call.completed webhook. Also fires for calls that were never answered.
export const markCallEnded = () => { end(callStatus === 'live' ? Date.now() : endedAt || Date.now()); };
export const touchCall = () => { lastActivityAt = Date.now(); };
export const pushLine = (line: string) => { lines.push(line); lastActivityAt = Date.now(); };

export const getCallState = () => {
    if (callStatus === 'live' && lastActivityAt && Date.now() - lastActivityAt > IDLE_END_MS) {
        end(lastActivityAt); // the call really stopped when audio stopped
    }
    // serverNow lets the browser compute the timer without trusting its own clock.
    return { status: callStatus, lines, startedAt, endedAt, endCount, serverNow: Date.now() };
};
