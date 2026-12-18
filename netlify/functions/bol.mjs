// BOL signatures: every signature and initial on each job's Bill of Lading (from SmartMoving), checked against the crew's
// own timeline (Arrived, Loading, Finished Loading, Unloading, done). Start & walk-through signatures belong at arrival /
// start of loading; end-of-move signatures belong after unloading starts. CHIEF flags signatures signed late, signed too
// early, and ones missed when their time has passed — and alerts once per problem.
//   GET  /api/bol?date=YYYY-MM-DD   → { date, at, jobs:[{…, checks:[…], problems:n}] }
//   POST /api/bol                   → one-time import key (20 min), for the SmartMoving page that collects the BOLs
//   PUT  /api/bol {date, jobs:[…]}  → saves a day (x-import-token, API key, or app login)
import { json, CORS, isAppUser, isApiClient, strongStore, notify, dateToLocal, loadState } from "../lib/core.mjs";
const s = (v, n = 160) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const T = (v) => { const t = Date.parse(v || ""); return isNaN(t) ? null : t; };
const MIN = 60e3, START_GRACE = 45 * MIN, END_GRACE = 45 * MIN;
const fmt = (t) => (t ? new Date(t).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }) : "");

// what each box on the BOL is for, from the words right before it
export function classify(controls) {
  let sawReceived = false;
  return controls.map((c) => {
    const k = c.kind, raw = String(c.label || "").replace(/<[^>]*$/, "").replace(/\s+/g, " ").trim().slice(-120);
    const t = c.base ? String(c.base).replace(/\s+/g, " ").trim().slice(-160) : raw, cap = String(c.caption || "");
    let phase = "unknown", name = "Signature #" + c.n;
    const set = (p, n) => { phase = p; name = n; };
    if (k === "textbox") set("skip", "Text box");
    else if (/truck number/i.test(cap)) set("walk", "Walk-through: truck number");
    else if (/trailer number/i.test(cap)) set("walk", "Walk-through: trailer number");
    else if (/furniture given away/i.test(t)) set("optional", "Furniture given away");
    else if (k === "initials" && /@EndTime\s*$/i.test(raw)) set("end", "End time (initials)");
    else if (k === "initials" && /@StartTime\s*$/i.test(raw)) set("start", "Start time (initials)");
    else if (!c.base && /firehouse movers representative\s*$/i.test(t) && !/@CustomerName/i.test(t.slice(-45))) set(sawReceived ? "end" : "start", sawReceived ? "Firehouse rep (end of move)" : "Firehouse rep (start)");
    else if (/pamphlet|rights\s*&?\s*responsibilities/i.test(t)) set("start", "Rights & Responsibilities received");
    else if (/taken to the other location|been loaded or/i.test(t)) set("origin", "Final walk-through at origin: everything loaded (initials)");
    else if (/will not be present|not be present at/i.test(t)) set("optional", "Won't be at delivery: authorizes delivery");
    else if (/accept delivery|delivery of my shipment/i.test(t)) set("end", "Accepts delivery");
    else if (/received all of my belongings/i.test(t)) { set("end", "Received all belongings"); sawReceived = true; }
    else if (/pre-?existing|descovered|discovered during moving/i.test(t)) set("walk", "Walk-through: pre-existing damage");
    else if (!c.base && /truck number/i.test(t)) set("walk", "Walk-through: truck number");
    else if (!c.base && /trailer number/i.test(t)) set("walk", "Walk-through: trailer number");
    else if (/read\s*&\s*understand|not written in this contract/i.test(t)) set("start", "Contract: read & understood");
    else if (/valuation/i.test(t)) set("start", "Valuation / coverage");
    return { ...c, phase, name, who: c.signer === "crew" ? "crew" : c.signer === "customer" || k === "initials" ? "customer" : "" }; // start/end time initials are the customer's
  });
}

// the windows each kind of signature belongs in, from the crew's timeline
export function check(job, now = Date.now(), dayOver = false) {
  const act = (job.activity || []).map((a) => ({ d: String(a.d || ""), t: T(a.at) })).filter((a) => a.t).sort((a, b) => a.t - b.t);
  const first = (re) => (act.find((a) => re.test(a.d)) || {}).t || null, last = (re) => { const xs = act.filter((a) => re.test(a.d)); return xs.length ? xs[xs.length - 1].t : null; };
  const arrived = first(/^arrived/i), loading = first(/^loading/i), finLoad = last(/finished loading/i), unloading = first(/^unloading/i);
  const done = T(job.completedAt) || last(/finished unloading|complete|job done|finished job/i) || null;
  const loadOnly = /load only|loading only/i.test(job.type || "") && !/unload/i.test(job.type || ""), unloadOnly = /unload only|unloading only/i.test(job.type || "");
  const startAt = unloadOnly ? (unloading || arrived) : (loading || arrived);
  const endFrom = loadOnly ? (finLoad || null) : (unloading || null);
  const endBy = done ? done + END_GRACE : null;
  const out = [], cls = classify(job.controls || []);
  // no crew timeline in SmartMoving (crew never tapped En Route / Loading): times can't be checked
  if (!act.length) {
    const req = cls.filter((c) => /start|walk|origin|end/.test(c.phase)), signed = req.filter((c) => T(c.at)).length;
    for (const c of cls) { if (c.phase === "skip") continue; const at = T(c.at); let status = "na", why = "";
      if (/start|walk|origin|end/.test(c.phase)) {
        if (!signed) { status = "na"; why = dayOver ? "BOL never started on this job" : "crew hasn't started yet"; }
        else if (at) { status = "ok"; why = "no crew timeline to check the time against"; }
        else if (dayOver || T(job.completedAt)) { status = "missed"; why = "not signed (BOL was started but this was skipped)"; }
        else { status = "waiting"; why = "not signed yet"; } }
      else status = at ? "ok" : "na";
      out.push({ n: c.n, kind: c.kind, phase: c.phase, name: c.name, who: c.who, at: c.at || "", status, why }); }
    return { checks: out, times: { arrived, loading, finLoad, unloading, done }, noTimeline: true, unused: !signed, problems: out.filter((c) => /late|early|missed/.test(c.status)).length };
  }
  for (const c of cls) {
    if (c.phase === "skip") continue;
    const at = T(c.at); let status = "ok", why = "";
    if (c.phase === "start" || c.phase === "walk") {
      if (!startAt) status = at ? "ok" : "waiting", why = at ? "" : "crew hasn't started yet";
      else if (at && at > startAt + START_GRACE) { status = "late"; why = `signed ${fmt(at)}, ${Math.round((at - startAt) / MIN)} min after ${unloadOnly ? "unloading" : "loading"} started (${fmt(startAt)})`; }
      else if (!at && now > startAt + START_GRACE) { status = "missed"; why = `not signed; due by ${fmt(startAt + START_GRACE)} (${unloadOnly ? "unloading" : "loading"} started ${fmt(startAt)})`; }
      else if (!at) { status = "waiting"; why = `due by ${fmt(startAt + START_GRACE)}`; }
    } else if (c.phase === "origin") {
      // final walk-through at the pickup: signed when loading is finished, before the truck leaves
      if (at && finLoad && at < finLoad - 15 * MIN) { status = "early"; why = `signed ${fmt(at)}, before loading finished (${fmt(finLoad)})`; }
      else if (at && !finLoad && loading && at < loading + 15 * MIN) { status = "early"; why = `signed ${fmt(at)}, right when loading started (${fmt(loading)})`; }
      else if (at && finLoad && at > finLoad + END_GRACE) { status = "late"; why = `signed ${fmt(at)}, ${Math.round((at - finLoad) / MIN)} min after loading finished (${fmt(finLoad)})`; }
      else if (!at && finLoad && now > finLoad + END_GRACE) { status = "missed"; why = `not signed; loading finished ${fmt(finLoad)}, due by ${fmt(finLoad + END_GRACE)}`; }
      else if (!at) { status = "waiting"; why = finLoad ? `due by ${fmt(finLoad + END_GRACE)}` : "due when loading is finished"; }
    } else if (c.phase === "end") {
      if (at && endFrom && at < endFrom - 5 * MIN) { status = "early"; why = `signed ${fmt(at)}, before ${loadOnly ? "loading finished" : "unloading started"} (${fmt(endFrom)})`; }
      else if (at && !endFrom && startAt && at < startAt + 60 * MIN && !done) { status = "early"; why = `signed ${fmt(at)}, at the start of the job (end-of-move signature)`; }
      else if (!at && endBy && now > endBy) { status = "missed"; why = `not signed; job finished ${fmt(done)}`; }
      else if (!at) { status = "waiting"; why = endFrom ? "due when the move is done" : "due at the end of the move"; }
    } else if (c.phase === "optional") { status = at ? "ok" : "na"; }
    else { status = at ? "ok" : "na"; }
    out.push({ n: c.n, kind: c.kind, phase: c.phase, name: c.name, who: c.who, at: c.at || "", status, why });
  }
  return { checks: out, times: { arrived, loading, finLoad, unloading, done }, problems: out.filter((c) => /late|early|missed/.test(c.status)).length };
}

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const st = strongStore(), url = new URL(req.url);
  let viaKey = false; const tk = req.headers.get("x-import-token");
  if (tk && req.method === "PUT") { const k = await st.get("bol-import", { type: "json" }).catch(() => null); viaKey = !!(k && k.tok === tk && k.exp > Date.now()); }
  if (!viaKey && !isAppUser(req) && !isApiClient(req)) return json({ error: "unauthorized" }, 401);
  if (req.method === "POST") { const tok = crypto.randomUUID(); await st.setJSON("bol-import", { tok, exp: Date.now() + 20 * 60e3 }); return json({ ok: true, tok }); }
  if (req.method === "PUT") {
    const b = await req.json().catch(() => null); if (!b || !Array.isArray(b.jobs) || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "")) return json({ error: "date and jobs required" }, 400);
    const jobs = b.jobs.slice(0, 80).map((j) => ({ jobId: s(j.jobId, 40), oppId: s(j.oppId, 40), jobNumber: s(j.jobNumber, 20), customer: s(j.customer, 80), type: s(j.type, 40),
      crew: (j.crew || []).slice(0, 12).map((x) => s(x, 40)), completedAt: s(j.completedAt, 40), activity: (j.activity || []).slice(0, 30).map((a) => ({ d: s(a.d, 40), at: s(a.at, 40), by: s(a.by, 40) })),
      doc: j.doc ? { id: s(j.doc.id, 40), title: s(j.doc.title, 120), completedAt: s(j.doc.completedAt, 40), isComplete: !!j.doc.isComplete } : null,
      controls: (j.controls || []).slice(0, 40).map((c, i) => ({ n: +c.n || i + 1, kind: s(c.kind, 20), label: s(c.label, 240), mark: !!c.mark, base: s(c.base, 240), caption: s(c.caption, 80), signer: /^(crew|customer)$/.test(c.signer) ? c.signer : "", at: s(c.at, 40) })) }));
    // crew from CHIEF's own board (SmartMoving only gives crew ids here)
    try { const { state } = await loadState(); for (const j of jobs) { if (j.crew.length) continue; const js = (state.jobs || []).filter((x) => x.smNum === j.jobNumber);
      j.crew = [...new Set(js.flatMap((x) => [x.lead, x.lead2, ...((x.more || []).map((m) => m && m.lead))]).filter(Boolean))].slice(0, 6); } } catch (e) {}
    const key = "bol:" + b.date, prev = (await st.get(key, { type: "json" }).catch(() => null)) || {};
    await st.setJSON(key, { date: b.date, at: Date.now(), jobs });
    // alert once per problem (only for today and yesterday, so an old day re-read doesn't ring the phone)
    const today = dateToLocal(new Date()).slice(0, 10), yday = dateToLocal(new Date(Date.now() - 864e5)).slice(0, 10);
    let alerts = 0;
    if (b.date === today || b.date === yday) {
      const sent = (await st.get("bol-alerted", { type: "json" }).catch(() => null)) || {}, site = process.env.URL || "", lines = [];
      for (const j of jobs) { const r = check(j, Date.now(), b.date < dateToLocal(new Date()).slice(0, 10)); for (const c of r.checks.filter((x) => /late|early|missed/.test(x.status))) { const k = `${j.jobNumber}:${c.n}:${c.status}`; if (sent[k]) continue; sent[k] = Date.now();
        lines.push(`${c.status === "missed" ? "⛔ Missed" : c.status === "early" ? "⏪ Too early" : "⏰ Late"} · #${j.jobNumber} ${j.customer}${j.crew.length ? " (" + j.crew[0] + ")" : ""}: ${c.who === "crew" ? "crew lead " : c.who === "customer" ? "customer " : ""}${c.name}, ${c.why}`); } }
      // the one that rings your phone: a job that's done while BOL signatures are still missing (once per job, again if it changes)
      const doneMiss = [];
      for (const j of jobs) { const r = check(j, Date.now(), b.date < today); const done = !!(r.times && r.times.done) || !!(j.doc && j.doc.isComplete); if (!done) continue;
        const un = r.checks.filter((c) => /^(start|walk|origin|end)$/.test(c.phase) && !c.at); if (!un.length) continue;
        const k = `done:${j.jobNumber}:${un.map((c) => c.n).join(",")}`; if (sent[k]) continue; sent[k] = Date.now();
        doneMiss.push(`#${j.jobNumber} ${j.customer}${j.crew.length ? " (" + j.crew[0] + ")" : ""}: ${un.length} missing (${un.map((c) => (c.who === "crew" ? "crew lead " : c.who === "customer" ? "customer " : "") + c.name.replace(/^Walk-through: /, "")).join(", ")})`); }
      if (doneMiss.length) await notify({ kind: "bol-done", title: doneMiss.length === 1 ? "🏁 Job done · BOL signatures missing" : `🏁 ${doneMiss.length} jobs done · BOL signatures missing`, message: doneMiss.slice(0, 10).join("\n"), click: site + "/#bol", clickLabel: "Open BOL signatures" }).catch(() => {});
      for (const k of Object.keys(sent)) if (Date.now() - sent[k] > 20 * 864e5) delete sent[k];
      await st.setJSON("bol-alerted", sent);
      if (lines.length) { alerts = lines.length; await notify({ kind: "bol", title: lines.length === 1 ? "✍ BOL signature problem" : `✍ ${lines.length} BOL signature problems`, message: lines.slice(0, 12).join("\n") + (lines.length > 12 ? `\n…and ${lines.length - 12} more` : ""), click: site + "/#bol", clickLabel: "Open BOL signatures" }).catch(() => {}); }
    }
    return json({ ok: true, jobs: jobs.length, alerts });
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("date") || "") ? url.searchParams.get("date") : dateToLocal(new Date()).slice(0, 10);
  const d = (await st.get("bol:" + date, { type: "json" }).catch(() => null)) || { date, at: null, jobs: [] };
  return json({ date, at: d.at, jobs: d.jobs.map((j) => ({ ...j, controls: undefined, ...check(j, Date.now(), date < dateToLocal(new Date()).slice(0, 10)) })) });
};
export const config = { path: ["/api/bol"] };
