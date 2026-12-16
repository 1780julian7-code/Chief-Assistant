// Customer confirmations from SmartMoving (Dispatch → Schedule → Customer Confirmation), plus how the office
// followed up on each job (texted, called, left voicemail…), shared by every device that opens CHIEF.
//   GET  /api/confirmations                      → { days: { "2026-12-12": { at, rows:[...] } }, log: { "148274-1": { how, at, note, hist } } }
//   PUT  /api/confirmations {date, rows}         → saves SmartMoving's list for that day (sent by CHIEF when the extension reads it)
//   POST /api/confirmations {num, how, note}     → records a follow-up: text | call | vm | noanswer | confirmed | clear
import { json, CORS, isAppUser, isApiClient, loadState, notify, inBackground, TZ } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";

const st = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
const s = (v, n = 80) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const HOW = ["text", "call", "email", "vm", "noanswer", "confirmed", "issue", "clear"];
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const nice = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

async function readAll() {
  const store = st(), days = {}, from = addDays(today(), -2);
  try {
    const { blobs } = await store.list({ prefix: "custconf/" });
    for (const b of blobs) {
      const d = b.key.slice(9);
      if (d < from) { try { await store.delete(b.key); } catch (e) {} continue; } // keep only the last two days and what's ahead
      const v = await store.get(b.key, { type: "json" }); if (v) days[d] = v;
    }
  } catch (e) {}
  const log = (await store.get("custconf-log", { type: "json" })) || {};
  const prefs = (await store.get("custconf-prefs", { type: "json" })) || {};
  return { days, log, prefs };
}

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);
  if (req.method === "GET") return json(await readAll());
  const b = await req.json().catch(() => ({}));

  if (req.method === "PUT") {
    const date = s(b.date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "date YYYY-MM-DD needed" }, 400);
    const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 200).map((r) => ({
      num: s(r.num, 20), type: s(r.type, 40), status: /^confirmed$/i.test(s(r.status)) ? "Confirmed" : "Not Confirmed",
      name: s(r.name, 60), phone: s(r.phone, 20), loc: s(r.loc, 120), dur: s(r.dur, 60), trucks: s(r.trucks, 4), movers: s(r.movers, 4),
      size: s(r.size, 40), source: s(r.source, 60), assigned: s(r.assigned, 60), href: /^https:\/\/[a-z0-9.-]*smartmoving\.com\//i.test(r.href || "") ? s(r.href, 300) : "",
    })).filter((r) => r.num || r.name);
    const store = st(), key = "custconf/" + date;
    const prev = await store.get(key, { type: "json" });
    await store.setJSON(key, { at: Date.now(), rows });
    // phone alert when a customer flips to Confirmed in SmartMoving (only for changes we saw happen)
    if (prev && Array.isArray(prev.rows) && date >= today()) {
      const was = new Map(prev.rows.map((r) => [r.num, r.status]));
      const flipped = rows.filter((r) => r.status === "Confirmed" && was.get(r.num) === "Not Confirmed");
      if (flipped.length) {
        let on = true; try { const { state } = await loadState(); on = (state.settings || {}).alertCustConfirm !== false; } catch (e) {}
        if (on) {
          const site = process.env.URL || "";
          await inBackground(context, () => notify({ title: `✅ ${flipped.length === 1 ? flipped[0].name + " confirmed" : flipped.length + " customers confirmed"} · ${nice(date)}`,
            message: flipped.map((r) => `${r.name} · ${r.type} · #${r.num}`).join("\n"), click: site ? site + "/#custconf" : "", clickLabel: "Open confirmations" }));
        }
      }
    }
    return json({ ok: true, date, count: rows.length });
  }

  if (req.method === "POST" && b.prefs && typeof b.prefs === "object") {
    // how each customer wants to be confirmed, read from the job's SmartMoving notes ("Confirmation Email", "Call to confirm"…),
    // or picked by hand in CHIEF (manual: true wins over the notes)
    const store = st(), prefs = (await store.get("custconf-prefs", { type: "json" })) || {}, now = Date.now();
    let n = 0;
    for (const [opp, v] of Object.entries(b.prefs).slice(0, 200)) {
      if (!/^[0-9a-f-]{36}$/i.test(opp) || !v) continue;
      const pref = ["email", "call", "text", ""].includes(v.pref) ? v.pref : "";
      if (prefs[opp] && prefs[opp].manual && !v.manual) { prefs[opp].email = s(v.email, 120) || prefs[opp].email; prefs[opp].line = s(v.line, 200); continue; }
      prefs[opp] = { pref, line: s(v.line, 200), email: s(v.email, 120) || (prefs[opp] && prefs[opp].email) || "", manual: !!v.manual, t: now }; n++;
    }
    for (const [k, v] of Object.entries(prefs)) if (now - (v.t || 0) > 45 * 864e5) delete prefs[k];
    await store.setJSON("custconf-prefs", prefs);
    return json({ ok: true, saved: n });
  }
  if (req.method === "POST") {
    const num = s(b.num, 20), how = s(b.how, 12);
    if (!num || !HOW.includes(how)) return json({ error: "num and how (" + HOW.join(", ") + ") needed" }, 400);
    const store = st(), log = (await store.get("custconf-log", { type: "json" })) || {};
    if (how === "clear") delete log[num];
    else {
      const cur = log[num] || { hist: [] };
      cur.how = how; cur.at = Date.now(); cur.note = s(b.note, 200); cur.date = s(b.date, 10) || cur.date || "";
      cur.hist = [...(cur.hist || []), { how, at: cur.at, note: cur.note }].slice(-12);
      log[num] = cur;
    }
    // forget follow-ups for jobs more than a week back
    const cut = Date.now() - 8 * 864e5; for (const [k, v] of Object.entries(log)) if ((v.at || 0) < cut) delete log[k];
    await store.setJSON("custconf-log", log);
    return json({ ok: true, num, entry: log[num] || null });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/confirmations"] };
