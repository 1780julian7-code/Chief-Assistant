// SmartMoving → CHIEF, straight from the CHIEF Live Chrome extension (no CHIEF tab needed).
// GET  /api/smlive        (signed in to CHIEF) → the extension's private token
// POST /api/smlive        header x-live-token → { date, jobs:[{num,status,at}], sms:{ "151675-1":[{at,text}] } }
import { json, CORS, isAppUser, loadState, updateState, jobChanges, announceJobChanges, strongStore, retryPushes } from "../lib/core.mjs";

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
    return n; };
  // nothing new: don't rewrite CHIEF's data every minute
  { const { state: peek } = await loadState(); if (!apply(peek)) return json({ ok: true, changed: 0 }); }
  const { state } = await updateState((cur) => { before = { jobs: JSON.parse(JSON.stringify(cur.jobs || [])) }; apply(cur); });
  if (n) { const p = announceJobChanges(jobChanges(before, state), state.settings || {}).catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; }
  return json({ ok: true, changed: n });
};
export const config = { path: "/api/smlive" };
