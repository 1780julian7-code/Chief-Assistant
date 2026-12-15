// CHIEF's Agent Desk: what each sub-agent reported, their latest status, and the briefings CHIEF sent you.
//   GET  /api/agents                     → { agents, status, reports, briefs, settings }
//   POST /api/agents {settings:{...}}    → briefing settings (am, hourly, eod, urgent, amAt, eodAt)
//   POST /api/agents {run:true}          → run every agent now (no briefing is sent early)
import { json, CORS, isAppUser, loadState, updateState, AGENTS, deskLoad, deskSave } from "../lib/core.mjs";
import { runAgents } from "../lib/agents.mjs";
const DEF = { am: true, hourly: true, eod: true, urgent: true, amAt: "07:00", eodAt: "18:00" };
const hm = (v, d) => (/^\d{2}:\d{2}$/.test(String(v || "")) ? v : d);

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req)) return json({ error: "unauthorized" }, 401);
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (b.settings) {
      let saved = null;
      await updateState((state) => { const cur = Object.assign({}, DEF, (state.settings || {}).agentBriefs || {}), n = b.settings;
        for (const k of ["am", "hourly", "eod", "urgent"]) if (k in n) cur[k] = !!n[k];
        cur.amAt = hm(n.amAt, cur.amAt); cur.eodAt = hm(n.eodAt, cur.eodAt); state.settings = state.settings || {}; state.settings.agentBriefs = cur; saved = cur; });
      return json({ ok: true, settings: saved });
    }
    if (b.run) {
      const d = await deskLoad(); d.ranAt = 0; await deskSave(d);
      const { state } = await loadState(); const r = await runAgents(state, new Date());
      return json({ ok: true, ...r });
    }
    return json({ error: "nothing to do" }, 400);
  }
  const [d, { state }] = await Promise.all([deskLoad(), loadState()]);
  return json({ agents: AGENTS, status: d.status || {}, reports: (d.reports || []).slice(0, 300), briefs: (d.briefs || []).slice(0, 40), ranAt: d.ranAt || 0, settings: Object.assign({}, DEF, (state.settings || {}).agentBriefs || {}) });
};

export const config = { path: ["/api/agents"] };
