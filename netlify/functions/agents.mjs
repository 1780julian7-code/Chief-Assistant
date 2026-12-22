// CHIEF's Agent Desk: what each sub-agent reported, their latest status, and the briefings CHIEF sent you.
//   GET  /api/agents                     → { agents, status, reports, briefs, settings }
//   POST /api/agents {settings:{...}}    → briefing settings (am, hourly, eod, urgent, amAt, eodAt)
//   POST /api/agents {act:{id,status:sent|dismissed,body}} → an action the agents got ready for your OK
//   POST /api/agents {run:true}          → run every agent now (no briefing is sent early)
//   POST /api/agents {inspNow:true}      → check the Fleet App now and get inspection reminder texts ready (any time, no phone alert)
import { json, CORS, isAppUser, loadState, updateState, AGENTS, deskLoad, deskSave } from "../lib/core.mjs";
import { runAgents, inspNow } from "../lib/agents.mjs";
import { whatStandsOut } from "../lib/insights.mjs";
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
    // an action the agents got ready: you sent it (from your phone), changed the text, or skipped it
    if (b.act && b.act.id) {
      const d = await deskLoad(); const a = (d.actions || []).find((x) => x.id === b.act.id); if (!a) return json({ error: "not found" }, 404);
      if (typeof b.act.body === "string") a.body = b.act.body.slice(0, 1000);
      if (["sent", "dismissed", "ready"].includes(b.act.status)) { a.status = b.act.status; a.doneAt = Date.now(); a.by = String(b.act.by || "").slice(0, 40); }
      await deskSave(d); return json({ ok: true, action: a });
    }
    // 🧠 run "What stands out" again now (one AI call)
    if (b.insight) {
      const r = await whatStandsOut(new Date()); const d = await deskLoad(); const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
      d.insight = { day, at: Date.now(), text: r.text, err: r.err, facts: r.facts }; await deskSave(d); return json({ ok: !r.err, insight: d.insight });
    }
    if (b.inspNow) {
      try { const { state } = await loadState(); return json({ ok: true, ...(await inspNow(state, new Date())) }); }
      catch (e) { return json({ error: String(e.message || e), code: e.code || "error" }, e.code === "not_configured" ? 503 : 502); }
    }
    if (b.run) {
      const d = await deskLoad(); d.ranAt = 0; await deskSave(d);
      const { state } = await loadState(); const r = await runAgents(state, new Date());
      return json({ ok: true, ...r });
    }
    return json({ error: "nothing to do" }, 400);
  }
  const [d, { state }] = await Promise.all([deskLoad(), loadState()]);
  return json({ agents: AGENTS, status: d.status || {}, reports: (d.reports || []).slice(0, 300), briefs: (d.briefs || []).slice(0, 40), actions: (d.actions || []).slice(0, 60), insight: d.insight || null, ranAt: d.ranAt || 0, settings: Object.assign({}, DEF, (state.settings || {}).agentBriefs || {}) });
};

export const config = { path: ["/api/agents"] };
