import { WebSocketServer, WebSocket } from 'ws';
import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { StreamConnector, StreamType } from '@frejun/teler';
import { callStreamHandler, remoteStreamHandler, resetConf, resetRemoteAudio, resetTranscript } from './streamHandlers';
import { config as cfg } from '../core/config';
import { markCallEnded } from '../core/callState';

export const wss = new WebSocketServer({ noServer: true });

// One bidirectional bridge: FreJun call audio <-> Gemini Live.
// Saanvi's brain is static (geminiConfig.ts) — no per-call brain loading.
const connector = new StreamConnector(
    `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${cfg.googleApiKey}`,
    StreamType.BIDIRECTIONAL,
    callStreamHandler(),
    remoteStreamHandler()
);

export let remoteWsURL: WebSocket;

wss.on('connection', async (callWs: WebSocket) => {
    console.log('Teler connected to WebSocket');
    resetConf();
    resetTranscript();
    resetRemoteAudio();
    callWs.on('close', () => { markCallEnded(); resetRemoteAudio(); }); // hang-up: end + bill the call now // also writes the debug WAVs when AUDIO_DEBUG=1
    remoteWsURL = await connector.bridgeStream(callWs as any);
});

export const handleUpgrade = (request: IncomingMessage, socket: Socket, head: Buffer) => {
    if (request.url === '/api/v1/media-stream') {
        wss.handleUpgrade(request, socket, head, (ws) => {
            wss.emit('connection', ws);
        });
    } else {
        socket.destroy();
    }
};
