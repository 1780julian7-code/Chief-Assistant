// Forms: documents made on CHIEF's Forms page (memos, acknowledgments, incident reports, write-ups, checklists),
// kept as saved forms or as your own templates.
//   GET  /api/forms                         → { forms:[…], templates:[…] }
//   POST /api/forms {save:{id?, kind:"form"|"template", doc}}  → saves (new or update)
//   POST /api/forms {remove:id}            → deletes one
import { json, CORS, isAppUser, strongStore } from "../lib/core.mjs";
const s = (v, n = 200) => String(v == null ? "" : v).slice(0, n);
const clean = (d) => ({
  template: s(d.template, 40), title: s(d.title, 200), date: s(d.date, 40), body: s(d.body, 20000), footer: s(d.footer, 200),
  fields: (Array.isArray(d.fields) ? d.fields : []).slice(0, 40).map((f) => ({ label: s(f && f.label, 80), value: s(f && f.value, 2000) })),
  items: (Array.isArray(d.items) ? d.items : []).slice(0, 80).map((x) => s(x, 300)),
  sigs: (Array.isArray(d.sigs) ? d.sigs : []).slice(0, 6).map((x) => s(x, 60)),
  rows: Math.max(0, Math.min(40, +d.rows || 0)),
  look: Object.fromEntries(["logo", "header", "rule", "date", "sigs", "footer"].map((k) => [k, !!(d.look || {})[k]])),
  person: s(d.person, 80),
});
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req)) return json({ error: "unauthorized" }, 401);
  const st = strongStore(), KEY = "forms", all = (await st.get(KEY, { type: "json" })) || { items: [] };
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (b.save && b.save.doc) {
      const kind = b.save.kind === "template" ? "template" : "form", doc = clean(b.save.doc);
      let it = b.save.id && all.items.find((x) => x.id === b.save.id);
      if (it) Object.assign(it, { doc, kind, updatedAt: Date.now() });
      else { it = { id: crypto.randomUUID().slice(0, 12), kind, doc, at: Date.now(), updatedAt: Date.now(), by: s(b.by, 40) }; all.items.unshift(it); }
      all.items = all.items.slice(0, 500); await st.setJSON(KEY, all); return json({ ok: true, item: it });
    }
    if (b.remove) { all.items = all.items.filter((x) => x.id !== b.remove); await st.setJSON(KEY, all); return json({ ok: true }); }
    return json({ error: "nothing to do" }, 400);
  }
  return json({ forms: all.items.filter((x) => x.kind === "form"), templates: all.items.filter((x) => x.kind === "template") });
};
export const config = { path: ["/api/forms"] };
