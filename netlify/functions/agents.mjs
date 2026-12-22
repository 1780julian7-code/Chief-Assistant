// CHIEF's Agent Desk: what each sub-agent reported, their latest status, and the briefings CHIEF sent you.
//   GET  /api/agents                     → { agents, status, reports, briefs, settings }
//   POST /api/agents {settings:{...}}    → briefing settings (am, hourly, eod, urgent, amAt, eodAt)
//   POST /api/agents {act:{id,status:sent|dismissed,body}} → an action the agents got ready for your OK
//   POST /api/agents {run:true}          → run every agent now (no briefing is sent early)
//   POST /api/agents {inspNow:true}      → check the Fleet App now and get inspection reminder texts ready (any time, no phone alert)
import { json, CORS, isAppUser, loadState, updateState, AGENTS, deskLoad, deskSave, strongStore } from "../lib/core.mjs";
import { runAgents, inspNow } from "../lib/agents.mjs";
import { whatStandsOut } from "../lib/insights.mjs";
const DEF = { am: true, hourly: true, eod: true, urgent: true, amAt: "07:00", eodAt: "18:00" };
const hm = (v, d) => (/^\d{2}:\d{2}$/.test(String(v || "")) ? v : d);

// inspection reminders you texted: kept apart from the Agent Desk (one small entry per crew, per day) so an agent run that
// saves the desk at the same moment can't put a texted crew back on "Not inspected today"
const txKey = (k) => "insp-texted/" + String(k).replace(/^act:insp:/, "").replace(/[^\w\-:&. ]/g, "_");
async function textedToday() {
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }), st = strongStore(), out = {};
  try { const { blobs } = await st.list({ prefix: "insp-texted/" + day }); for (const b of blobs) { const v = await st.get(b.key, { type: "json" }); if (v && v.key) out[v.key] = v; } } catch (e) {}
  return out;
}
const withTexted = (list, tx) => (list || []).map((x) => (x && x.status === "ready" && tx[x.key] ? { ...x, status: "sent", doneAt: tx[x.key].at, by: tx[x.key].by || x.by } : x));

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
      await deskSave(d);
      if (String(a.key || "").startsWith("act:insp:")) { const st = strongStore();
        try { if (a.status === "sent") await st.setJSON(txKey(a.key), { key: a.key, at: Date.now(), by: a.by || "" }); else if (a.status === "ready") await st.delete(txKey(a.key)); } catch (e) {} }
      return json({ ok: true, action: a });
    }
    // 🧠 run "What stands out" again now (one AI call)
    if (b.insight) {
      const r = await whatStandsOut(new Date()); const d = await deskLoad(); const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
      d.insight = { day, at: Date.now(), text: r.text, err: r.err, facts: r.facts }; await deskSave(d); return json({ ok: !r.err, insight: d.insight });
    }
    if (b.inspNow) {
      try { const { state } = await loadState(); const r = await inspNow(state, new Date()); return json({ ok: true, ...r, actions: withTexted(r.actions, await textedToday()) }); }
      catch (e) { return json({ error: String(e.message || e), code: e.code || "error" }, e.code === "not_configured" ? 503 : 502); }
    }
    if (b.run) {
      const d = await deskLoad(); d.ranAt = 0; await deskSave(d);
      const { state } = await loadState(); const r = await runAgents(state, new Date());
      return json({ ok: true, ...r });
    }
    return json({ error: "nothing to do" }, 400);
  }
  const [d, { state }, tx] = await Promise.all([deskLoad(), loadState(), textedToday()]);
  return json({ agents: AGENTS, status: d.status || {}, reports: (d.reports || []).slice(0, 300), briefs: (d.briefs || []).slice(0, 40), actions: withTexted((d.actions || []).slice(0, 60), tx), insight: d.insight || null, ranAt: d.ranAt || 0, settings: Object.assign({}, DEF, (state.settings || {}).agentBriefs || {}) });
};

export const config = { path: ["/api/agents"] };
