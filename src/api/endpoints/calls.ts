import { Router, Request, Response } from 'express';
import { config } from '../../core/config';
import { Client, CallFlow } from "@frejun/teler";
import { setDialedNumber, setCallAgent } from '../../core/callState';
import { normalizeAgent, DEFAULT_AGENT } from '../../core/geminiConfig';

export const callRouter = Router();

export const getFlowUrl           = () => `https://${process.env.SERVER_DOMAIN}/api/v1/calls/flow`;
export const getStatusCallbackUrl = () => `https://${process.env.SERVER_DOMAIN}/api/v1/webhooks/receiver`;
export const getMediaStreamURL    = () => `wss://${process.env.SERVER_DOMAIN}/api/v1/media-stream`;

// Outbound dial: FreJun rings `toNumber` from `fromNumber`, then streams the
// call media to our /flow (which points FreJun at our media-stream WS).
callRouter.post('/initiate-call', async (req: Request, res: Response) => {
    try {
        const { fromNumber, toNumber, record, agent } = req.body;
        if (!toNumber) return res.status(400).json({ message: 'toNumber required' });

        setDialedNumber(String(toNumber)); // so the cost log shows who was called
        const chosen = normalizeAgent(agent) ?? DEFAULT_AGENT;
        setCallAgent(chosen);
        console.log(`[agent] calling ${toNumber} as: ${chosen}`);
        const client = new Client(config.telerKey);
        const call = await client.calls.create({
            from_number: fromNumber || process.env.FREJUN_FROM_NUMBER,
            to_number: toNumber,
            flow_url: getFlowUrl(),
            status_callback_url: getStatusCallbackUrl(),
            record: record ?? true
        });

        console.log(`Call created successfully: ${JSON.stringify(call)}`);
        res.status(200).json({ message: 'Call initiated', call });
    } catch (error) {
        res.status(500).json({ message: 'Failed to initiate call', error });
    }
});

// FreJun fetches this to learn where to stream the call audio.
callRouter.post('/flow', (_req: Request, res: Response) => {
    const mediaStreamUrl = getMediaStreamURL();
    res.json(CallFlow.stream(mediaStreamUrl, { sampleRate: '16k', chunkSize: 1200, record: false }));
});
