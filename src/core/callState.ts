// src/core/callState.ts
// Standalone call-state store. Imports NOTHING, so it cannot create an
// import cycle between systemRouter <-> streamHandlers <-> wsServer.

type CallStatus = 'idle' | 'live' | 'ended';

let callStatus: CallStatus = 'idle';
let lastActivityAt = 0;
let lines: string[] = [];

const IDLE_END_MS = 6000; // no caller audio for 6s => call treated as ended

export const markCallLive = () => { lines = []; callStatus = 'live'; lastActivityAt = Date.now(); };
export const markCallEnded = () => { callStatus = 'ended'; };
export const touchCall = () => { lastActivityAt = Date.now(); };
export const pushLine = (line: string) => { lines.push(line); lastActivityAt = Date.now(); };

export const getCallState = () => {
    if (callStatus === 'live' && lastActivityAt && Date.now() - lastActivityAt > IDLE_END_MS) {
        callStatus = 'ended';
    }
    return { status: callStatus, lines };
};
