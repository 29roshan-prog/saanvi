import { Router, Request, Response } from 'express';
import { recordCall } from '../../core/costStore';
import { markCallEnded } from '../../core/callState'; // +++ added: instant "Disconnected"

export const webhookRouter = Router();

// FreJun posts call lifecycle events here. We only use call.completed to log
// the call's cost for the dashboard. (No Supabase, no lead extraction.)
webhookRouter.post('/receiver', (req: Request, res: Response) => {
    const data = req.body;
    console.log("--------Webhook Payload--------");
    console.log(JSON.stringify(data, null, 2));
    try {
        if (data && data.event === 'call.completed' && data.data) {
            const d = data.data;
            const durSec = (d.duration || 0) / 1000;
            recordCall(d.call_id || '', d.to || '', durSec);
            markCallEnded(); // +++ added: flip frontend to "Disconnected" immediately on hangup
        }
    } catch (e) {
        console.log('[webhook] error', e);
    }
    res.send({ msg: "Received webhooks" });
});
