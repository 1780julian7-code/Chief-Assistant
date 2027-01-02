// SmartMoving → CHIEF, straight from the CHIEF Live Chrome extension (no CHIEF tab needed).
// GET  /api/smlive        (signed in to CHIEF) → the extension's private token
// POST /api/smlive        header x-live-token → { date, jobs:[{num,status,at}], sms:{ "151675-1":[{at,text}] } }
import { json, CORS, isAppUser, loadState, updateState, jobChanges, announceJobChanges, strongStore, retryPushes, notify, crewLockedJob } from "../lib/core.mjs";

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

// "TRL 21 Alex & TRL 03 Jorge - 4 **note**" → trucks, crew lead(s), note
const parseRow = (n) => { const t = String(n || ""); const trucks = (t.match(/\b(TRL|TRK)\s*0*\d+/gi) || []).map((x) => x.toUpperCase().replace(/\s*0*(\d+)/, (m, d) => " " + d.padStart(2, "0")));
  const note = ((t.match(/\*{2,}\s*([^*]+?)\s*\*+/) || [])[1] || "").trim();
  const lead = t.replace(/\*{2,}[\s\S]*$/, "").split(/\s+-\s+\d/)[0].replace(/^\s*\d+\s*TRK\s*-\s*/i, "").replace(/\b(TRL|TRK)\s*\d+/gi, "").replace(/\s*&\s*/g, " & ").replace(/^[\s&]+|[\s&]+$/g, "").replace(/\s+/g, " ").trim();
  return { trucks: [...new Set(trucks)], lead, note }; };
export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response("", { headers: { ...CORS, "Access-Control-Allow-Headers": "content-type,x-live-token" } });
  if (req.method === "GET") { if (!isAppUser(req)) return json({ error: "sign in to CHIEF" }, 401); return json({ token: await token(new URL(req.url).searchParams.get("new") === "1") }); }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const given = req.headers.get("x-live-token") || ""; if (!given || given !== (await token(false))) return json({ error: "bad token" }, 401);
  // alerts ntfy turned away ("too many") go out again on the next 30-second check instead of waiting 5 minutes
  { const rp = retryPushes().catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(rp); }
  let b = {}; try { b = await req.json(); } catch (e) { return json({ error: "bad json" }, 400); }
  // heartbeat: every post from the extension says the office computer is up; ping also says whether SmartMoving is signed in
  try { const st = strongStore(), seen = (await st.get("smlive-seen", { type: "json" })) || {}; const now = Date.now();
    const signedIn = b.ping ? b.ping.signedIn !== false : true; const prevOut = seen.signedIn === false;
    const nx = { ...seen, t: now, signedIn, ver: (b.ping && b.ping.ver) || seen.ver || "", signedOutSince: signedIn ? 0 : (prevOut ? seen.signedOutSince || now : now) };
    // when job statuses themselves last came in (a ping alone doesn't mean statuses are flowing)
    const gotJobs = Array.isArray(b.jobs) && b.jobs.some((x) => x && x.status); if (gotJobs) nx.jobsAt = now;
    if (b.ping || now - (seen.t || 0) > 60e3 || seen.signedIn !== signedIn || (gotJobs && now - (seen.jobsAt || 0) > 5 * 60e3)) await st.setJSON("smlive-seen", nx);
    if (b.ping) return json({ ok: true }); } catch (e) {}
  // SmartMoving templates (email/SMS, documents/BOL, sales, crew notes): alert when one changes
  if (Array.isArray(b.templates) && b.templates.length) {
    const st = strongStore(), prev = await st.get("sm-templates", { type: "json" }), now = {};
    for (const t of b.templates.slice(0, 400)) if (t && t.id) now[t.id] = { k: String(t.k || "").slice(0, 30), n: String(t.n || "").slice(0, 120), s: String(t.s || ""), by: String(t.by || "").slice(0, 60), at: String(t.at || "") };
    if (prev && prev.items) { const lines = [], rows = [];
      const prevDates = new Set(Object.keys(prev.items).filter((id) => id.startsWith("slot:")).map((id) => id.split(":")[1]));
      const nowDates = new Set(b.dates || []), prevKinds = new Set(Object.values(prev.items).map((o) => o.k));
      for (const [id, t] of Object.entries(now)) { const o = prev.items[id]; const when = t.at ? new Date(t.at).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
        if (id.startsWith("slot:")) { const dt = id.split(":")[1]; if (!prevDates.has(dt)) continue; // a day just came into view: nothing to compare yet
          const day = String(t.k).replace(/\s*row.*$/, "");
          if (!o) { const a = parseRow(t.n); rows.push(`🚚 ${day}: ${a.trucks.join(" & ") || "a truck row"} added${a.lead ? " · crew " + a.lead : ""}`); }
          else if (o.s !== t.s) { const a = parseRow(o.n), z = parseRow(t.n), unit = z.trucks.join(" & ") || a.trucks.join(" & ") || "A row";
            const gone = a.trucks.filter((x) => !z.trucks.includes(x)), added = z.trucks.filter((x) => !a.trucks.includes(x));
            if (gone.length && added.length) rows.push(`🔁 ${day}: ${gone.join(" & ")} changed to ${added.join(" & ")}${z.lead ? " · crew " + z.lead : ""}`);
            else { if (added.length) rows.push(`🚚 ${day}: ${added.join(" & ")} added to ${a.trucks.join(" & ") || "the row"}${z.lead ? " · crew " + z.lead : ""}`);
              if (gone.length) rows.push(`🗑 ${day}: ${gone.join(" & ")} taken off ${z.trucks.join(" & ") || "the row"}`); }
            if (a.lead !== z.lead) rows.push(`👥 ${day}: ${unit} crew changed ${a.lead || "(none)"} → ${z.lead || "(none)"}`);
            if (a.note !== z.note && !gone.length && !added.length && a.lead === z.lead) rows.push(`📝 ${day}: ${unit} note${z.note ? ": " + z.note : " removed"}`); }
          continue; }
        if (!o && !prevKinds.has(t.k)) continue; // first time CHIEF sees this kind: just remember it
        if (!o && t.k === "Schedule template" && Object.values(prev.items).some((x) => x.k === t.k && x.n === t.n)) continue; // re-saved: reported as edited below
        if (!o) lines.push(`🆕 ${t.k}: "${t.n}" was ${t.k === "Truck" ? "added to SmartMoving" : "added"}`); else if (o.s !== t.s) lines.push(`✏️ ${t.k}: "${t.n}" was changed${t.by ? " by " + t.by : ""}${when ? " · " + when : ""}`); }
      for (const [id, o] of Object.entries(prev.items)) { if (now[id]) continue;
        if (id.startsWith("slot:")) { if (nowDates.has(id.split(":")[1])) { const a = parseRow(o.n); rows.push(`🗑 ${String(o.k).replace(/\s*row.*$/, "")}: ${a.trucks.join(" & ") || "a truck row"} removed${a.lead ? " · crew " + a.lead : ""}`); } else now[id] = o; continue; }
        if (o.k === "Schedule template" && Object.values(now).some((t) => t.k === o.k && t.n === o.n && !prev.items[Object.keys(now).find((k) => now[k] === t)])) { lines.push(`✏️ Schedule template "${o.n}" was edited (saved again)`); continue; }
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
  const week = Array.isArray(b.week) ? b.week.slice(0, 25) : []; // the extension reads today + 3 weeks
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
    // full street addresses (and map points) of every pickup and delivery, straight from SmartMoving: kept current on each job
    const ST = { alabama:"AL",alaska:"AK",arizona:"AZ",arkansas:"AR",california:"CA",colorado:"CO",connecticut:"CT",delaware:"DE",florida:"FL",georgia:"GA",hawaii:"HI",idaho:"ID",illinois:"IL",indiana:"IN",iowa:"IA",kansas:"KS",kentucky:"KY",louisiana:"LA",maine:"ME",maryland:"MD",massachusetts:"MA",michigan:"MI",minnesota:"MN",mississippi:"MS",missouri:"MO",montana:"MT",nebraska:"NE",nevada:"NV","new hampshire":"NH","new jersey":"NJ","new mexico":"NM","new york":"NY","north carolina":"NC","north dakota":"ND",ohio:"OH",oklahoma:"OK",oregon:"OR",pennsylvania:"PA","rhode island":"RI","south carolina":"SC","south dakota":"SD",tennessee:"TN",texas:"TX",utah:"UT",vermont:"VT",virginia:"VA",washington:"WA","west virginia":"WV",wisconsin:"WI",wyoming:"WY" };
    const short = (a) => String(a || "").replace(/,\s*([A-Za-z ]+?)\s+(\d{5}(?:-\d{4})?)?\s*$/, (m, n, z) => { const c = ST[n.trim().toLowerCase()]; return c ? ", " + c + (z ? " " + z : "") : m; });
    const addrs = (j, r) => { const st = (Array.isArray(r.stops) ? r.stops : []).filter((x) => x && x.a).slice(0, 8)
        .map((x) => ({ k: String(x.k || "Stop").slice(0, 20), a: short(String(x.a).slice(0, 200)), lat: +x.lat || null, lng: +x.lng || null, p: String(x.p || "").slice(0, 80) }));
      if (!st.length || (JSON.stringify(st) === JSON.stringify(j.stops || []) && j.addrV === 2)) return false;
      j.addrV = 2;
      j.stops = st; const o = st.find((x) => x.k === "Pickup") || st[0], dd = st.length > 1 ? ([...st].reverse().find((x) => x.k === "Delivery") || st[st.length - 1]) : null;
      // the full street address shows on every job card
      j.fromAddr = o.a; j.from = o.a; j.fromLL = o.lat ? { lat: o.lat, lng: o.lng } : null;
      // a load day lists only the pickup: its destination comes from the same move's other days (filled in below), never the pickup again
      if (dd) { j.toAddr = dd.a; j.to = dd.a; j.toLL = dd.lat ? { lat: dd.lat, lng: dd.lng } : null; delete j.toFromDay; }
      else { if (j.to === o.a || j.toAddr === o.a) { j.to = r.to || j.toCity || ""; } j.toAddr = ""; j.toLL = null; }
      return true; };
    // a SmartMoving job that's no longer on its day (moved with no new day yet, or taken off): after two reads in a row that
    // loaded fine (d.ok) and don't have it, it comes off that day in CHIEF (kept, not deleted: date cleared, offBoard noted).
    // A day that failed to load is never sent, so it can't clear anything. Jobs added by hand (not from SmartMoving) are left alone.
    for (const d of week) { if (!d || d.ok !== true || !/^\d{4}-\d{2}-\d{2}$/.test(d.date || "") || d.date < today()) continue;
      const have = new Set((d.rows || []).map((r) => nk(r.smNum))), now = Date.now();
      for (const j of cur.jobs || []) { if (!j || j.gone || j.date !== d.date || !j.smNum || (j.source && j.source !== "SmartMoving")) continue;
        if (have.has(nk(j.smNum))) { if (j.wkMiss) { delete j.wkMiss; delete j.wkMissAt; } continue; }
        if (!j.wkMiss || now - (j.wkMissAt || 0) > 6 * 3600e3) { j.wkMiss = 1; j.wkMissAt = now; n++; continue; }
        if (now - j.wkMissAt < 8 * 60e3) continue; // the second miss has to be a separate read
        j.offBoard = { from: j.date, at: now }; (j.log = j.log || []).push({ t: now, m: "Not on SmartMoving's " + j.date + " schedule anymore" }); j.date = ""; delete j.wkMiss; delete j.wkMissAt; j.edited = now; j.updatedAt = now; n++; } }
    for (const d of week) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || "")) continue;
      for (const r of (d.rows || []).slice(0, 150)) { if (!r || !r.smNum) continue;
        const all = cur.jobs || (cur.jobs = []);
        // the copy CHIEF shows for this job: same day first, a crew set by hand (🔒) first, then the newest SmartMoving read
        const cands = all.filter((x) => nk(x.smNum) === nk(r.smNum) && !x.gone).sort((a, b) => ((b.date === d.date) - (a.date === d.date)) || (crewLockedJob(b) - crewLockedJob(a)) || ((+b.boardAt || 0) - (+a.boardAt || 0)));
        let j = cands[0];
        if (!j) { const now = Date.now(); j = { id: newId(), added: now, source: "SmartMoving", status: "new", check: {}, log: [{ t: now, m: "Added from SmartMoving's schedule for " + d.date }], phone: "", email: "",
            smNum: r.smNum, customer: r.customer || "", date: d.date, time: r.time || "", arrive: r.arrive || "", from: r.from || "", to: r.to || "", fromCity: r.fromCity || "", toCity: r.toCity || "",
            type: r.type || "Move", hours: r.hours || "", trucks: String(r.trucks || 1), truck: r.truck || "", truck2: "", lead: r.lead || "", lead2: "", movers: r.movers || [], notes: r.notes || "",
            order: 1, smSig: r.truck || "", weekAt: now, edited: now, updatedAt: now };
          addrs(j, r); all.push(j); n++; continue; }
        let ch = false; const set = (k, v) => { if (v && j[k] !== v) { j[k] = v; ch = true; } };
        if (addrs(j, r)) ch = true;
        if (j.date !== d.date && !(j.date && j.date < today())) { (j.log = j.log || []).push({ t: Date.now(), m: "SmartMoving moved it from " + (j.date || "no day") + " to " + d.date }); j.date = d.date; if (j.offBoard) delete j.offBoard; ch = true; }
        set("customer", r.customer); if (!j.time) set("time", r.time); if (!j.arrive) set("arrive", r.arrive);
        if (!j.from) set("from", r.from); if (!j.to) set("to", r.to);
        // crews and trucks follow SmartMoving's board (every truck on the row), unless you set that crew by hand in CHIEF (🔒)
        const C = Array.isArray(r.crews) ? r.crews.filter((c) => c && c.truck) : [];
        if (C.length && !crewLockedJob(j)) {
          const first = (s) => String(s || "").toLowerCase().replace(/^(a&h|amg|stj|jnm)\s+/i, "").split(/\s+/)[0];
          const keepName = (smLead, had) => (had && smLead && first(had) === first(smLead)) ? had : (smLead || had || ""); // keep CHIEF's full name when it's the same person
          const cur2 = [[j.truck, j.lead], [j.truck2, j.lead2], ...((j.more || []).map((m) => [m && m.truck, m && m.lead]))].filter((x) => x[0]);
          const want = C.map((c, i) => [c.truck, keepName(c.lead, (cur2.find((x) => String(x[0]).toUpperCase() === c.truck) || cur2[i] || [])[1])]);
          const sig = (L) => L.map((x) => String(x[0] || "").toUpperCase() + ":" + first(x[1])).join("|");
          if (sig(cur2) !== sig(want)) {
            j.truck = want[0][0]; j.lead = want[0][1]; j.truck2 = want[1] ? want[1][0] : ""; j.lead2 = want[1] ? want[1][1] : ""; j.more = want.slice(2).map((x) => ({ truck: x[0], lead: x[1] })); j.trucks = String(want.length);
            (j.log = j.log || []).push({ t: Date.now(), m: "Crew from SmartMoving: " + want.map((x) => x[0] + " " + x[1]).join(" & ") }); ch = true; }
          if (!j.boardAt || Date.now() - j.boardAt > 60e3) { j.boardAt = Date.now(); ch = true; } // this copy is the current one
        } else if (!j.truck && !j.lead) { set("truck", r.truck); set("lead", r.lead); }
        if (!(j.movers || []).length && (r.movers || []).length) { j.movers = r.movers; ch = true; }
        if (j.smCancelled && !(d.cancelled || []).includes(r.smNum)) { delete j.smCancelled; ch = true; }
        if (ch) { j.edited = Date.now(); j.updatedAt = Date.now(); n++; } }
      for (const no of (d.cancelled || []).slice(0, 100)) for (const j of (cur.jobs || []).filter((x) => nk(x.smNum) === nk(no) && x.date === d.date && !x.smCancelled)) {
        j.smCancelled = { at: Date.now(), date: d.date }; (j.log = j.log || []).push({ t: Date.now(), m: "❌ Cancelled in SmartMoving" }); j.edited = Date.now(); j.updatedAt = Date.now(); n++; } }
    // a day with only a pickup (load day of a 2-day move) gets the move's delivery address from its other days
    if (week.length) for (const j of cur.jobs || []) { if (!j.smNum || j.gone || !(j.stops || []).length || j.stops.length > 1) continue;
      const b = String(j.smNum).split("-")[0], sib = (cur.jobs || []).filter((x) => x !== j && !x.gone && x.smNum && String(x.smNum).split("-")[0] === b && x.toAddr && x.toAddr !== j.fromAddr).sort((x, y) => String(x.date).localeCompare(String(y.date)))[0];
      if (sib && j.toAddr !== sib.toAddr) { j.toAddr = sib.toAddr; j.to = sib.toAddr; j.toLL = sib.toLL || null; j.toFromDay = sib.date || ""; j.edited = Date.now(); j.updatedAt = Date.now(); n++; } }
    return n; };
  // nothing new: don't rewrite CHIEF's data every minute
  { const { state: peek } = await loadState(); if (!apply(peek)) return json({ ok: true, changed: 0 }); }
  const { state } = await updateState((cur) => { before = { jobs: JSON.parse(JSON.stringify(cur.jobs || [])) }; apply(cur); });
  if (n) { const p = announceJobChanges(jobChanges(before, state), state.settings || {}).catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; }
  return json({ ok: true, changed: n });
};
export const config = { path: "/api/smlive" };
