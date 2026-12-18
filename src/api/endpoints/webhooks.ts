import { Router, Request, Response } from 'express';
import { recordFromWebhook } from '../../core/costStore';
import { markCallEnded } from '../../core/callState';

export const webhookRouter = Router();

// FreJun posts call lifecycle events here. On call completion we end the call in the
// UI and attach FreJun's call id to the cost entry (the cost itself is measured by our
// own call timer, so it is recorded even if this payload's shape differs).
webhookRouter.post('/receiver', (req: Request, res: Response) => {
    const body = req.body || {};
    console.log('--------Webhook Payload--------');
    console.log(JSON.stringify(body, null, 2));
    try {
        const d = body.data || body;
        const event = String(body.event || body.type || d.event || d.status || '').toLowerCase();
        if (/complete|ended|hangup|disconnect/.test(event)) {
            markCallEnded(); // records the call from our timer if it was live
            // FreJun's `duration` is in milliseconds (as the original code assumed).
            const ms = Number(d.duration ?? d.duration_ms ?? 0);
            const sec = ms ? ms / 1000 : Number(d.duration_sec ?? d.call_duration ?? 0);
            recordFromWebhook(String(d.call_id || d.callId || ''), String(d.to || d.to_number || ''), sec || 0);
        }
    } catch (e) {
        console.log('[webhook] error', e);
    }
    res.send({ msg: 'Received webhooks' });
});
