import { getCosts } from '../core/costStore';
import { getCallState } from '../core/callState'; // +++ added (standalone module — no import cycle)
import { Router } from "express";
import { Request, Response } from "express";
import { getServerDomain } from "../utils/ngrokUtils";
import { config } from "../core/config";
import { DEFAULT_AGENT, AGENTS } from "../core/geminiConfig";
import { COMPANIES } from "../core/agents";

export const systemRouter = Router();

systemRouter.get('/', async (_req: Request, res: Response) => {
    const currentNgrokURL = await getServerDomain();
    res.json({
        "message": "Teler Gemini Node Bridge is running",
        "status": "healthy",
        "server_domain": currentNgrokURL
    });
});

systemRouter.get('/health', (_req: Request, res: Response) => {
    res.json({
        "status": "healthy",
        "service": "teler-gemini-node-bridge",
        "defaultAgent": DEFAULT_AGENT,
        "agents": AGENTS}
    )
});

systemRouter.get('/ngrok-status', async (_req: Request, res: Response) => {
    const currentNgrokURL = await getServerDomain();
    res.json({
        "ngrok_running": currentNgrokURL ?? false,
        "current_ngrok_url": currentNgrokURL ? `https://${currentNgrokURL}` : false,
        "fallback_domain": config.serverDomain
    })
});

// Companies Saanvi can call for - the dashboard builds its picker from this.
systemRouter.get('/agents', (_req: Request, res: Response) => {
    res.json({ default: DEFAULT_AGENT, agents: COMPANIES.map((c) => ({ id: c.id, label: c.label })) });
});

systemRouter.get('/costs', (_req: Request, res: Response) => { res.json(getCosts()); });

// +++ added: live transcript + call status for the standalone frontend
systemRouter.get('/live-transcript', (_req: Request, res: Response) => { res.json(getCallState()); });

// Debug recordings (only exist when AUDIO_DEBUG=1). Open /debug-audio in a browser to list and download.
systemRouter.get('/debug-audio', (_req: Request, res: Response) => {
    const fs = require('fs') as typeof import('fs');
    const files = fs.existsSync('debug-audio') ? fs.readdirSync('debug-audio').filter(f => f.endsWith('.wav')).sort().reverse() : [];
    res.type('text/html').send(files.length
        ? files.map(f => `<a href="/debug-audio/${f}">${f}</a>`).join('<br>')
        : 'No recordings yet. Set AUDIO_DEBUG=1, make a call, hang up, then refresh.');
});
systemRouter.get('/debug-audio/:file', (req: Request, res: Response) => {
    const file = String(req.params.file);
    if (!/^[\w.-]+\.wav$/.test(file)) return res.status(400).send('bad name');
    const path = require('path') as typeof import('path');
    res.download(path.resolve('debug-audio', file), (err) => { if (err && !res.headersSent) res.status(404).send('not found'); });
});

systemRouter.get('/dashboard', (_req: Request, res: Response) => {
  res.type('text/html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name=viewport content="width=device-width,initial-scale=1"><title>Saanvi - Gemini</title><style>*{box-sizing:border-box}body{font-family:system-ui;background:#0a1230;color:#e8ecff;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center}.card{background:#111a3e;border:1px solid #223066;border-radius:16px;padding:32px;width:420px}.logo{width:52px;height:52px;border-radius:12px;background:linear-gradient(135deg,#4285f4,#9b72cb);display:flex;align-items:center;justify-content:center;font-size:24px;margin-bottom:16px}h1{font-size:20px;margin:0 0 4px}p{font-size:12px;color:#8a97c7;margin:0 0 24px}input{width:100%;padding:12px 14px;border-radius:8px;border:1px solid #223066;background:#0a1230;color:#fff;font-size:14px;margin-bottom:12px;box-sizing:border-box}button{width:100%;padding:12px;background:#4285f4;border:0;border-radius:8px;font-weight:700;color:#fff;cursor:pointer;font-size:15px}.msg{margin-top:14px;font-size:13px;min-height:18px;color:#7CFFB2}.err{color:#ff6b6b}.info{margin-top:20px;display:flex;gap:10px}.stat{flex:1;background:#0a1230;border:1px solid #223066;border-radius:10px;padding:12px;text-align:center}.stat .k{font-size:10px;color:#8a97c7;text-transform:uppercase}.stat .v{font-size:14px;font-weight:700;margin-top:4px;color:#4285f4}</style></head><body><div class=card><div class=logo>&#10024;</div><h1>Saanvi &mdash; Gemini Live</h1><p>SkyUp Digital Solutions &bull; Gemini 3.8 &bull; Zephyr</p><input id=ph placeholder="+91XXXXXXXXXX" value="+919731851791"/><button onclick="go()">&#128222; Call Now</button><div class=msg id=msg></div><div class=info><div class=stat><div class=k>Model</div><div class=v>Gemini 3.8</div></div><div class=stat><div class=k>Voice</div><div class=v>Zephyr</div></div><div class=stat><div class=k>Telephony</div><div class=v>FreJun</div></div></div><div style="margin-top:20px;background:#0a1230;border:1px solid #223066;border-radius:12px;padding:16px"><div style="font-size:12px;color:#8a97c7;text-transform:uppercase;margin-bottom:12px">Call Costs (Live)</div><div style="display:flex;gap:10px;margin-bottom:12px"><div style="flex:1;text-align:center"><div style="font-size:10px;color:#8a97c7">Total Spent</div><div style="font-size:22px;font-weight:800;color:#22d3ee" id=totalSpent>Rs 0</div></div><div style="flex:1;text-align:center"><div style="font-size:10px;color:#8a97c7">Gemini/min</div><div style="font-size:16px;font-weight:700;color:#4285f4">Rs 2.21</div></div><div style="flex:1;text-align:center"><div style="font-size:10px;color:#8a97c7">FreJun/min</div><div style="font-size:16px;font-weight:700;color:#4285f4">Rs 0.30</div></div></div><div id=costRows style="font-size:12px;color:#8a97c7;max-height:180px;overflow:auto"></div></div></div><script>async function go(){var p=document.getElementById("ph").value.trim(),m=document.getElementById("msg");if(!p){m.textContent="Enter phone";m.className="msg err";return;}m.textContent="Calling...";m.className="msg";try{var r=await fetch("/api/v1/calls/initiate-call",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fromNumber:"+918065978608",toNumber:p})});var j=await r.json();m.textContent=j.message==="Call initiated"?"Call triggered! Ringing...":"Error: "+JSON.stringify(j);m.className=j.message==="Call initiated"?"msg":"msg err";}catch(e){m.textContent="Error: "+e.message;m.className="msg err";}}async function loadCosts(){try{var r=await fetch("/costs");var j=await r.json();document.getElementById("totalSpent").textContent="Rs "+j.totalSpent.toFixed(2);document.getElementById("costRows").innerHTML=j.calls.slice(0,10).map(function(c){return "<div style=\\"padding:8px 0;border-bottom:1px solid #1a2550\\">"+c.to+" &middot; "+c.durationSec+"s &middot; <b style=\\"color:#22d3ee\\">Rs "+c.total.toFixed(2)+"</b> <span style=\\"font-size:10px\\">(G:"+c.geminiCost.toFixed(2)+" + F:"+c.frejunCost.toFixed(2)+")</span></div>";}).join("")||"<div style=\\"padding:8px 0\\">No calls yet</div>";}catch(e){}}
loadCosts();setInterval(loadCosts,3000);
document.getElementById("ph").addEventListener("keydown",function(e){if(e.key==="Enter")go();});</script></body></html>`);
});
