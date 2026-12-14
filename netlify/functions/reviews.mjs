// Reviews from SmartMoving → Smart Reputation (Google and SmartMoving reviews), read by the Firehouse extension every 2 hours.
//   GET /api/reviews             → { reviews:[{key,name,date,stars,source,job,text,crew,at}] } newest first, last 5 years (kept for each crew member's file)
//   PUT /api/reviews {reviews}   → saves them; a new 5-star review → phone alert naming the crew (credited in Crew Progress)
import { json, CORS, isAppUser, notify, strongStore, crewHistory } from "../lib/core.mjs";
const s = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const iso = (d) => { const t = Date.parse(d); return isNaN(t) ? "" : new Date(t).toISOString().slice(0, 10); };

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const st = strongStore(), KEY = "reviews";
  // one-time import key (15 min) so a logged-in SmartMoving page can hand over a big batch of reviews
  let viaKey = false;
  const tk = req.headers.get("x-import-token");
  if (tk && req.method === "PUT") { const k = await st.get("reviews-import", { type: "json" }).catch(() => null); viaKey = !!(k && k.tok && k.tok === tk && k.exp > Date.now()); }
  if (!viaKey && !isAppUser(req)) return json({ error: "unauthorized" }, 401);
  if (req.method === "POST") { const tok = crypto.randomUUID(); await st.setJSON("reviews-import", { tok, exp: Date.now() + 15 * 60e3 }); return json({ ok: true, tok }); }
  const all = (await st.get(KEY, { type: "json" })) || {};
  if (req.method === "PUT") {
    const b = await req.json().catch(() => null); if (!b || !Array.isArray(b.reviews)) return json({ error: "reviews required" }, 400);
    const first = !Object.keys(all).length || viaKey, fresh = [];
    let hist = {}; try { hist = await crewHistory(); } catch (e) {}
    for (const r of b.reviews.slice(0, viaKey ? 1000 : 60)) {
      const name = s(r.name, 80), date = iso(r.date) || s(r.date, 20), job = s(r.job, 20); if (!name) continue;
      const key = `${name}|${date}|${job}`.toLowerCase();
      let crew = (Array.isArray(r.crew) ? r.crew : []).map((x) => s(x, 60)).filter(Boolean).slice(0, 12);
      if (!crew.length && job) { const h = (hist[job.split("-")[0]] || []).find((x) => x.smNum === job) || (hist[job.split("-")[0]] || [])[0]; if (h) crew = [h.lead, h.lead2, ...(h.movers || [])].filter(Boolean); }
      const rec = { key, name, date, stars: Math.max(0, Math.min(5, +r.stars || 0)), source: /google/i.test(r.source) ? "Google" : /internal|smartmoving/i.test(r.source || "") ? "SmartMoving" : s(r.source, 30) || "SmartMoving", job, text: s(r.text, 1200), crew };
      if (!all[key]) { rec.at = Date.now(); all[key] = rec; if (!first) fresh.push(rec); }
      else Object.assign(all[key], { stars: rec.stars, text: rec.text || all[key].text, crew: crew.length ? crew : all[key].crew });
    }
    const cut = new Date(Date.now() - 5 * 365 * 864e5).toISOString().slice(0, 10);
    for (const [k, v] of Object.entries(all)) if (v.date && v.date < cut) delete all[k];
    await st.setJSON(KEY, all);
    const five = fresh; // every new review, any number of stars
    if (five.length) {
      const site = process.env.URL || "";
      const line = (r) => `${"★".repeat(r.stars)}${r.stars <= 3 ? " ⚠️" : ""} ${r.name} (${r.source})${r.job ? " · #" + r.job : ""}${r.crew.length ? "\nCrew: " + r.crew.join(", ") : ""}${r.text ? "\n“" + r.text.slice(0, 160) + (r.text.length > 160 ? "…" : "") + "”" : ""}`;
      await notify({ kind: "review", title: five.length === 1 ? `${five[0].stars <= 3 ? "⚠️ " + five[0].stars + "-star" : "⭐ " + five[0].stars + "-star"} review: ${five[0].name}` : `⭐ ${five.length} new reviews${five.some((r) => r.stars <= 3) ? " (includes a low one)" : ""}`, message: five.slice(0, 5).map(line).join("\n\n"), click: site ? site + "/#progress" : "", clickLabel: "Open Crew Progress" }).catch(() => {});
    }
    return json({ ok: true, count: Object.keys(all).length, fresh: fresh.length });
  }
  return json({ reviews: Object.values(all).sort((a, b) => String(b.date).localeCompare(String(a.date))) });
};

export const config = { path: ["/api/reviews"] };
