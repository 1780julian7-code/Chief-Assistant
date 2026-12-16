// Sales numbers from SmartMoving Smart Insights reports (team performance, activity, lead sources, lost reasons).
// Only totals per salesperson / source / reason are kept — no customer names, emails or phone numbers.
//   GET  /api/sales            → { summary, history }
//   POST /api/sales            → one-time import key (15 min) for a logged-in SmartMoving page
//   PUT  /api/sales {summary}  → saves the latest summary (x-import-token or app login)
import { json, CORS, isAppUser, strongStore } from "../lib/core.mjs";
const s = (v, n = 80) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const num = (v) => (isFinite(+v) ? Math.round(+v * 100) / 100 : 0);
const clean = (o, depth = 0) => {
  if (depth > 6) return null;
  if (Array.isArray(o)) return o.slice(0, 400).map((x) => clean(x, depth + 1));
  if (o && typeof o === "object") { const r = {}; for (const [k, v] of Object.entries(o).slice(0, 80)) { if (/email|phone|customer/i.test(k)) continue; r[s(k, 40)] = clean(v, depth + 1); } return r; }
  if (typeof o === "number") return num(o);
  if (typeof o === "boolean" || o == null) return o;
  return s(o, 120);
};

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const st = strongStore();
  let viaKey = false;
  const tk = req.headers.get("x-import-token");
  if (tk && req.method === "PUT") { const k = await st.get("sales-import", { type: "json" }).catch(() => null); viaKey = !!(k && k.tok && k.tok === tk && k.exp > Date.now()); }
  if (!viaKey && !isAppUser(req)) return json({ error: "unauthorized" }, 401);
  if (req.method === "POST") { const tok = crypto.randomUUID(); await st.setJSON("sales-import", { tok, exp: Date.now() + 15 * 60e3 }); return json({ ok: true, tok }); }
  if (req.method === "PUT") {
    const b = await req.json().catch(() => null);
    if (!b || !b.summary || typeof b.summary !== "object") return json({ error: "summary required" }, 400);
    const summary = clean(b.summary); summary.savedAt = Date.now();
    await st.setJSON("sales", summary);
    // daily snapshot of the headline numbers (kept 2 years) for trend lines
    const hist = (await st.get("sales-history", { type: "json" }).catch(() => null)) || {};
    const day = new Date(Date.now() - 6 * 36e5).toISOString().slice(0, 10);
    if (summary.kpi) hist[day] = summary.kpi;
    const cut = new Date(Date.now() - 730 * 864e5).toISOString().slice(0, 10);
    for (const k of Object.keys(hist)) if (k < cut) delete hist[k];
    await st.setJSON("sales-history", hist);
    return json({ ok: true });
  }
  const summary = await st.get("sales", { type: "json" }).catch(() => null);
  const history = await st.get("sales-history", { type: "json" }).catch(() => null);
  return json({ summary: summary || null, history: history || {} });
};

export const config = { path: ["/api/sales"] };
