// SmartMoving → CHIEF, straight from the CHIEF Live Chrome extension (no CHIEF tab needed).
// GET  /api/smlive        (signed in to CHIEF) → the extension's private token
// POST /api/smlive        header x-live-token → { date, jobs:[{num,status,at}], sms:{ "151675-1":[{at,text}] } }
import { json, CORS, isAppUser, loadState, updateState, jobChanges, announceJobChanges, strongStore, retryPushes, notify } from "../lib/core.mjs";

const KEY = "smlive-token";
function smStage(raw) { const t = String(raw || "").trim(); if (!t) return "";
  if (/^(job\s+)?(complete|completed|done)\b|^finished(?!\s*load)/i.test(t)) return "Done";
  if (/unload|delivering/i.test(t)) return "Unloading";
  if (/^(job\s+)?pack(ing|ed)?\b/i.test(t)) return "Packing";
  if (/driv|transit|en ?route.*(dest|drop)|finished\s*load|^loaded\b|on (the )?way to (dest|drop)/i.test(t)) return "In transit";
  if (/load|^start|picking up/i.test(t)) return "Loading";
  if (/arriv|on ?site|at (origin|destination)/i.test(t)) return "Arrived";
  if (/en ?route|on (the )?way|heading/i.test(t)) return "En route";
  return ""; }
const clockM = (t) => { const m = String(t || "").match(/(\d{1,2}):(\d{2})\s*([AP])M/i); return m ? ((+m[1] % 12) + (/p/i.test(m[3]) ? 12 : 0)) * 60 + (+m[2]) : null; };
const clockS = (m) => ((Math.floor(m / 60) % 12) || 12) + ":" + String(m % 60).padStart(2, "0") + " " + (m >= 720 ? "PM" : "AM");
const smsKind = (t) => /has arrived|crew is here|crew has arrived/i.test(t || "") ? "here" : /arriv|on (the|their) way|en ?route|minutes away/i.test(t || "") ? "way" : "";
const nk = (x) => String(x || "").replace(/\s+/g, "");

async function token(fresh) { const st = strongStore(); let t = null; try { t = await st.get(KEY, { type: "json" }); } catch (e) {}
  if (!t || fresh) { const b = new Uint8Array(24); crypto.getRandomValues(b); t = { t: [...b].map((x) => x.toString(16).padStart(2, "0")).join(""), at: Date.now() }; await st.setJSON(KEY, t); }
  return t.t; }

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response("", { headers: { ...CORS, "Access-Control-Allow-Headers": "content-type,x-live-token" } });
  if (req.method === "GET") { if (!isAppUser(req)) return json({ error: "sign in to CHIEF" }, 401); return json({ token: await token(new URL(req.url).searchParams.get("new") === "1") }); }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const given = req.headers.get("x-live-token") || ""; if (!given || given !== (await token(false))) return json({ error: "bad token" }, 401);
  // alerts ntfy turned away ("too many") go out again on the next 30-second check instead of waiting 5 minutes
  { const rp = retryPushes().catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(rp); }
  let b = {}; try { b = await req.json(); } catch (e) { return json({ error: "bad json" }, 400); }
  // SmartMoving templates (email/SMS, documents/BOL, sales, crew notes): alert when one changes
  if (Array.isArray(b.templates) && b.templates.length) {
    const st = strongStore(), prev = await st.get("sm-templates", { type: "json" }), now = {};
    for (const t of b.templates.slice(0, 400)) if (t && t.id) now[t.id] = { k: String(t.k || "").slice(0, 30), n: String(t.n || "").slice(0, 120), s: String(t.s || ""), by: String(t.by || "").slice(0, 60), at: String(t.at || "") };
    if (prev && prev.items) { const lines = [], rows = [];
      const prevDates = new Set(Object.keys(prev.items).filter((id) => id.startsWith("slot:")).map((id) => id.split(":")[1]));
      const nowDates = new Set(b.dates || []), prevKinds = new Set(Object.values(prev.items).map((o) => o.k));
      for (const [id, t] of Object.entries(now)) { const o = prev.items[id]; const when = t.at ? new Date(t.at).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
        if (id.startsWith("slot:")) { const dt = id.split(":")[1]; if (!prevDates.has(dt)) continue; // a day just came into view: nothing to compare yet
          if (!o) rows.push(`🆕 ${t.k}: added "${t.n}"`); else if (o.s !== t.s) rows.push(`✏️ ${t.k}: "${o.n}" → "${t.n}"`); continue; }
        if (!o && !prevKinds.has(t.k)) continue; // first time CHIEF sees this kind: just remember it
        if (!o) lines.push(`🆕 ${t.k}: "${t.n}" was added`); else if (o.s !== t.s) lines.push(`✏️ ${t.k}: "${t.n}" was changed${t.by ? " by " + t.by : ""}${when ? " · " + when : ""}`); }
      for (const [id, o] of Object.entries(prev.items)) { if (now[id]) continue;
        if (id.startsWith("slot:")) { if (nowDates.has(id.split(":")[1])) rows.push(`🗑 ${o.k}: removed "${o.n}"`); else now[id] = o; continue; }
        if ((b.kinds || []).includes(o.k)) lines.push(`🗑 ${o.k}: "${o.n}" was removed`); else now[id] = o; }
      if (rows.length) { const p = notify({ kind: "templates", title: rows.length === 1 ? "📋 SmartMoving schedule changed" : `📋 ${rows.length} SmartMoving schedule changes`, message: rows.slice(0, 15).join("\n") }).catch(() => {});
        if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; }
      // keep the rows of days that are no longer sent only until they pass
      for (const id of Object.keys(now)) if (id.startsWith("slot:") && id.split(":")[1] < new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" })) delete now[id];
      if (lines.length) { const p = notify({ kind: "templates", title: lines.length === 1 ? "📝 SmartMoving template changed" : `📝 ${lines.length} SmartMoving templates changed`, message: lines.slice(0, 12).join("\n") }).catch(() => {});
        if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; } }
    await st.setJSON("sm-templates", { at: Date.now(), items: now });
    if (!Array.isArray(b.jobs) && !Array.isArray(b.week) && !b.sms) return json({ ok: true, templates: Object.keys(now).length });
  }
  const week = Array.isArray(b.week) ? b.week.slice(0, 10) : [];
  const newId = () => Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-6);
  const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const day = String(b.date || ""), list = Array.isArray(b.jobs) ? b.jobs.slice(0, 200) : [], sms = b.sms && typeof b.sms === "object" ? b.sms : {};
  let before = null, n = 0;
  const apply = (cur) => { n = 0;
    const jobs = (cur.jobs || []).filter((j) => (!day || j.date === day) && !j.smCancelled && !j.gone);
    for (const x of list) { const raw = x.status ? String(x.status) + (x.at ? " @ " + x.at : "") : ""; if (!raw) continue;
      for (const j of jobs.filter((j) => nk(j.smNum) === nk(x.num))) { if (raw === j.smStatus) continue; j.smStatus = raw; const st = smStage(raw);
        if (st && st !== j.stage && !(j.stage === "Done" && st !== "Done")) { const at = x.at || ""; j.stage = st; j.stageAt = at; (j.track = j.track || []).push({ s: st, at, t: Date.now(), by: "SmartMoving" });
          (j.log = j.log || []).push({ t: Date.now(), m: "SmartMoving: " + raw }); n++; }
        j.edited = Date.now(); j.updatedAt = Date.now(); } }
    for (const num of Object.keys(sms)) { const texts = (sms[num] || []).filter((t) => t && t.at);
      const way = texts.filter((t) => smsKind(t.text) === "way").sort((a, b) => (clockM(a.at) || 0) - (clockM(b.at) || 0))[0];
      const here = texts.filter((t) => smsKind(t.text) === "here").sort((a, b) => (clockM(a.at) || 0) - (clockM(b.at) || 0))[0];
      for (const j of jobs.filter((j) => nk(j.smNum) === nk(num))) { let ch = false;
        if (way && !(j.arrSms && j.arrSms.at === way.at)) { const mm = String(way.text || "").match(/about\s+(\d+)\s*(min|minutes?|hours?|hrs?)/i); const min = mm ? (+mm[1]) * (/^h/i.test(mm[2]) ? 60 : 1) : null, at = clockM(way.at);
          j.arrSms = { at: way.at, text: String(way.text || "").slice(0, 200), min, eta: at != null && min != null ? clockS(at + min) : "", t: Date.now() }; ch = true; }
        if (here && !(j.hereSms && j.hereSms.at === here.at)) { j.hereSms = { at: here.at, text: String(here.text || "").slice(0, 200), t: Date.now() }; ch = true; }
        if (ch) { j.edited = Date.now(); j.updatedAt = Date.now(); n++; } } }
    // the coming days' schedule straight from SmartMoving (sent by the CHIEF Live extension every 10 minutes).
    // Adds jobs CHIEF doesn't have yet and moves jobs whose day changed. It never removes a job and never
    // overwrites a crew CHIEF already has (the SmartMoving board page has the full crew; this only fills gaps).
    for (const d of week) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || "")) continue;
      for (const r of (d.rows || []).slice(0, 150)) { if (!r || !r.smNum) continue;
        const all = cur.jobs || (cur.jobs = []); let j = all.find((x) => nk(x.smNum) === nk(r.smNum) && !x.gone);
        if (!j) { const now = Date.now(); j = { id: newId(), added: now, source: "SmartMoving", status: "new", check: {}, log: [{ t: now, m: "Added from SmartMoving's schedule for " + d.date }], phone: "", email: "",
            smNum: r.smNum, customer: r.customer || "", date: d.date, time: r.time || "", arrive: r.arrive || "", from: r.from || "", to: r.to || "", fromCity: r.fromCity || "", toCity: r.toCity || "",
            type: r.type || "Move", hours: r.hours || "", trucks: String(r.trucks || 1), truck: r.truck || "", truck2: "", lead: r.lead || "", lead2: "", movers: r.movers || [], notes: r.notes || "",
            order: 1, smSig: r.truck || "", weekAt: now, edited: now, updatedAt: now };
          all.push(j); n++; continue; }
        let ch = false; const set = (k, v) => { if (v && j[k] !== v) { j[k] = v; ch = true; } };
        if (j.date !== d.date && !(j.date && j.date < today())) { (j.log = j.log || []).push({ t: Date.now(), m: "SmartMoving moved it from " + (j.date || "no day") + " to " + d.date }); j.date = d.date; if (j.offBoard) delete j.offBoard; ch = true; }
        set("customer", r.customer); if (!j.time) set("time", r.time); if (!j.arrive) set("arrive", r.arrive);
        if (!j.from) set("from", r.from); if (!j.to) set("to", r.to);
        if (!j.truck && !j.lead) { set("truck", r.truck); set("lead", r.lead); }
        if (!(j.movers || []).length && (r.movers || []).length) { j.movers = r.movers; ch = true; }
        if (j.smCancelled && !(d.cancelled || []).includes(r.smNum)) { delete j.smCancelled; ch = true; }
        if (ch) { j.edited = Date.now(); j.updatedAt = Date.now(); n++; } }
      for (const no of (d.cancelled || []).slice(0, 100)) for (const j of (cur.jobs || []).filter((x) => nk(x.smNum) === nk(no) && x.date === d.date && !x.smCancelled)) {
        j.smCancelled = { at: Date.now(), date: d.date }; (j.log = j.log || []).push({ t: Date.now(), m: "❌ Cancelled in SmartMoving" }); j.edited = Date.now(); j.updatedAt = Date.now(); n++; } }
    return n; };
  // nothing new: don't rewrite CHIEF's data every minute
  { const { state: peek } = await loadState(); if (!apply(peek)) return json({ ok: true, changed: 0 }); }
  const { state } = await updateState((cur) => { before = { jobs: JSON.parse(JSON.stringify(cur.jobs || [])) }; apply(cur); });
  if (n) { const p = announceJobChanges(jobChanges(before, state), state.settings || {}).catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; }
  return json({ ok: true, changed: n });
};
export const config = { path: "/api/smlive" };
