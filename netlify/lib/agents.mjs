// CHIEF's sub-agents. Each agent watches one area, files what it finds on CHIEF's Agent Desk, and CHIEF turns the desk
// into your briefings (morning, hourly, end of day) on top of the urgent alerts it already sends once.
//   Dispatch agent         SmartMoving jobs today, crews done, cancels/reschedules, out-of-town moves
//   Fleet agent            truck/trailer problems open, fixed, out of service, missed inspections
//   Claims & Reviews agent claims (and who did the job), low reviews, gift-card suggestions for top reviewers
//   Crew agent             check-in texts sent / opened / answered, crews that haven't answered
//   Paperwork agent        BOL signatures (late / too early / missed), BOLs left open, fix-it texts to crew leads
//   Systems agent          CHIEF's own feeds: BOL reader, vault maps, agent errors
// The agents are rule-based (no AI cost). When ANTHROPIC_API_KEY is set they can be given AI write-ups later.
import { strongStore, dateToLocal, fetchFleet, notify, AGENTS, deskLoad, deskSave, fileReport, inspRace } from "./core.mjs";
import { attendanceCheck } from "../functions/progress.mjs";
import { whatStandsOut } from "./insights.mjs";
import { check as bolCheck } from "../functions/bol.mjs";

const day = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
// ---------- actions the agents get ready for your OK (texts go out from your own phone when you approve them) ----------
const firstName = (n) => String(n || "").replace(/^\*/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").trim().split(/\s+/)[0] || "";
function crewPhone(state, name) {
  const want = String(name || "").replace(/^\*/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").trim().toLowerCase(); if (!want) return null;
  const [f, l] = want.replace(/\./g, "").split(/\s+/);
  const list = (state.crew || []).filter((c) => c && c.phone);
  let hit = list.find((c) => String(c.name).toLowerCase() === want) || list.find((c) => String(c.short || "").toLowerCase() === want) || list.find((c) => (c.aka || []).some((a) => String(a).toLowerCase() === want));
  if (!hit) { let m = list.filter((c) => { const p = String(c.name).toLowerCase().replace(/\./g, "").split(/\s+/); return (p[0] === f || (f.length >= 3 && p[0].startsWith(f))) && (!l || (p[1] || "").startsWith(l[0])); });
    if (m.length > 1) { const leads = m.filter((c) => /lead/i.test(c.role || "")); if (leads.length) m = leads; } hit = m.length === 1 ? m[0] : null; }
  return hit ? { name: hit.name, phone: hit.phone } : null;
}
const signOff = (state) => ((state.settings || {}).name && !/^sir$/i.test(state.settings.name) ? state.settings.name : "Julian") + ", Firehouse dispatch";
const isLLCName = (state, name) => { const c = crewPhone(state, name); const rec = c && (state.crew || []).find((x) => x.name === c.name); return !!(rec && rec.company && !/^firehouse$/i.test(rec.company)); };
const clockMin = (t) => { const m = String(t || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])/i); if (!m) return null; return ((+m[1] % 12) + (/p/i.test(m[3]) ? 12 : 0)) * 60 + (+m[2] || 0); };
const hmMin = (hm) => { const [h, m] = String(hm).split(":").map(Number); return h * 60 + m; };
const clockS = (m) => ((Math.floor(m / 60) % 12) || 12) + ":" + String(m % 60).padStart(2, "0") + (m >= 720 ? " PM" : " AM");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const jobsOn = (state, d) => { const g = new Map(); for (const j of state.jobs || []) { if (j.date !== d || j.gone || j.smCancelled || !(j.customer || j.smNum)) continue; const k = j.smNum || j.id; g.set(k, [...(g.get(k) || []), j]); } return g; };

// ---------- the four agents: each returns { summary, metrics:[[label,value]], findings:[{key,level,title,text,link}] } ----------
async function dispatchAgent({ state, today, nowHM, site }) {
  const g = jobsOn(state, today), all = [...g.values()];
  const done = all.filter((x) => x.every((j) => j.stage === "Done")).length;
  const moving = all.filter((x) => !x.every((j) => j.stage === "Done") && x.some((j) => j.stage && !/^(Scheduled|Booked)$/i.test(j.stage))).length;
  const waiting = all.length - done - moving;
  const tmr = new Date(Date.parse(today + "T12:00:00Z") + 864e5).toISOString().slice(0, 10), tomorrow = jobsOn(state, tmr).size;
  const cancelled = (state.jobs || []).filter((j) => j.smCancelled && (j.date === today || j.date === tmr)).length;
  const findings = [];
  if (nowHM >= "17:30" && all.length && done < all.length) {
    const open = all.filter((x) => !x.every((j) => j.stage === "Done")).map((x) => `${x[0].customer || "Job"}${x[0].smNum ? " #" + x[0].smNum : ""}${x[0].lead ? " (" + String(x[0].lead).split(" ")[0] + ")" : ""}`);
    findings.push({ key: `disp:late:${today}`, level: "info", title: `${plural(open.length, "job")} still not marked done`, text: open.slice(0, 8).join("\n"), link: site + "/#jobtrack" });
  }
  const actions = [];
  // late leaving: first job of the day, crew still not en route 30 minutes after their leave-by time (arrival + 30)
  if (nowHM >= "06:45" && nowHM <= "10:30") {
    for (const x of all) { const j = x.slice().sort((a, b) => (a.order || 9) - (b.order || 9))[0]; if (!j || (j.order && j.order > 1) || !j.lead) continue;
      if (x.some((y) => (y.stage && !/^(Scheduled|Booked)$/i.test(y.stage)) || (y.track || []).some((t) => t.s && t.s !== "Scheduled"))) continue;
      const arrive = clockMin(j.crewTime) ?? (isLLCName(state, j.lead) ? 7 * 60 : 6 * 60), by = arrive + 30, late = hmMin(nowHM) - by;
      if (late < 30) continue; const who = crewPhone(state, j.lead); if (!who) continue;
      actions.push({ key: `act:late:${today}:${firstName(j.lead).toLowerCase()}`, title: `Text ${firstName(j.lead)}: not en route yet (${late} min past ${clockS(by)})`, why: `${j.customer || "First job"}${j.smNum ? " #" + j.smNum : ""} · ${j.truck || ""} · SmartMoving still shows them not en route.`,
        to: [who], body: `Hi ${firstName(j.lead)}, SmartMoving doesn't show you en route yet to ${j.customer || "your first job"}${j.fromCity ? " in " + j.fromCity : ""}. What's your ETA? Please tap En Route when you head out. Thanks! - ${signOff(state)}`, link: site + "/#jobtrack" }); }
  }
  // tomorrow's reminder: one text per crew lead with their jobs in order, truck and first stop (5 PM to 8 PM)
  if (nowHM >= "17:00" && nowHM <= "20:00") {
    const byLead = {}; for (const x of jobsOn(state, tmr).values()) for (const j of x) for (const [lead, truck] of [[j.lead, j.truck], [j.lead2, j.truck2]]) { if (!lead) continue; const k = firstName(lead).toLowerCase(); (byLead[k] = byLead[k] || { lead, jobs: [] }).jobs.push({ ...j, myTruck: truck || j.truck }); }
    const dayName = new Date(tmr + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
    const sentTo = new Set();
    for (const [k, g] of Object.entries(byLead)) { const who = crewPhone(state, g.lead); if (!who || sentTo.has(who.phone)) continue; sentTo.add(who.phone);
      const seen = new Set(), js = g.jobs.filter((j) => { const id = j.smNum || j.id; if (seen.has(id)) return false; seen.add(id); return true; }).sort((a, b) => (a.order || 9) - (b.order || 9));
      const lines = js.map((j, i) => `${i + 1}) ${j.customer || "Job"}${j.arrive ? " · arrive " + j.arrive.replace(/^(\d+)a$/i, "$1 AM").replace(/^(\d+)p$/i, "$1 PM") : i ? " · heads-up call" : ""} · ${j.myTruck || ""}${j.fromCity ? " · " + j.fromCity : ""}`).join("\n");
      actions.push({ key: `act:tmr:${tmr}:${k}`, title: `Text ${firstName(g.lead)}: tomorrow's ${plural(js.length, "job")}`, why: `${dayName}'s schedule from SmartMoving.`, to: [who],
        body: `Hi ${firstName(g.lead)}, here's ${dayName}:\n${lines}\nReply if anything looks off. Thanks! - ${signOff(state)}`, link: site + "/#crewjobs" }); }
  }
  return { summary: all.length ? `${done} of ${plural(all.length, "job")} done today · ${moving} in progress · ${waiting} not started · ${tomorrow} tomorrow` : `No jobs today · ${tomorrow} tomorrow`,
    metrics: [["Jobs today", all.length], ["Done", done], ["In progress", moving], ["Not started", waiting], ["Tomorrow", tomorrow], ["Cancelled (today/tomorrow)", cancelled]], findings, actions };
}

// ---------- inspection reminders: crews on today's Fleet App list with a trailer (or a Firehouse truck) not inspected ----------
function missingCrews(d) {
  const needTruck = (c) => c.truck && !/llc/i.test(c.truck) && !c.truckInspected;
  return (d.crews || []).filter((c) => (c.trailer && !c.trailerInspected) || needTruck(c)).map((c) => ({ lead: c.lead || "", truck: c.truck || "", trailer: c.trailer || "", truckOk: !!c.truckInspected, trailerOk: !!c.trailerInspected, llc: c.llc,
    units: [c.trailer && !c.trailerInspected ? c.trailer : "", needTruck(c) ? c.truck : ""].filter(Boolean) }));
}
// one ready text per crew lead (skips a crew whose jobs are all done today); withoutPhone keeps crews with no number on file
function inspActions({ state, today, site, missedCrews, withoutPhone = false }) {
  const out = [];
  for (const m of missedCrews) { const who = crewPhone(state, m.lead); if ((!who && !withoutPhone) || !m.units.length) continue;
    const f = firstName(m.lead).toLowerCase(), done = (state.jobs || []).filter((j) => j.date === today && firstName(j.lead).toLowerCase() === f);
    if (done.length && done.every((j) => j.stage === "Done")) continue;
    const U = (x) => String(x || "").toUpperCase().replace(/\s+/g, " ").trim(), tl = U(m.trailer); const mine = (state.jobs || []).filter((j) => j.date === today && ((tl && [j.truck, j.truck2].some((t) => U(t) === tl)) || [j.lead, j.lead2].some((l) => l && firstName(l).toLowerCase() === f)));
    const movers = [...new Set(mine.flatMap((j) => j.movers || []))].filter((n) => firstName(n).toLowerCase() !== f).slice(0, 8);
    const crew = { lead: m.lead, truck: m.truck || "", trailer: m.trailer || "", truckOk: !!m.truckOk, trailerOk: !!m.trailerOk, movers, jobs: mine.map((j) => j.customer || "").filter(Boolean).slice(0, 3) };
    out.push({ crew, key: `act:insp:${today}:${m.lead}`, title: `Text ${firstName(m.lead)}: ${m.units.join(" & ")} not inspected yet`, why: `The Fleet App has no inspection today for ${m.units.join(" and ")}.`,
      to: who ? [who] : [], body: `Hi ${firstName(m.lead)}, the Fleet App doesn't show an inspection yet today for ${m.units.join(" and ")}. Please do it before you head out, or as soon as you can safely stop. Thanks! - ${signOff(state)}`, link: site + "/#inspect" }); }
  return out;
}
// "Check now" on the Inspections page: fresh Fleet App check, reminder texts ready right away (any time of day),
// no phone alert (you're already looking). Texts for crews that have since inspected close by themselves.
export async function inspNow(state, now = new Date()) {
  const local = dateToLocal(now), today = local.slice(0, 10), site = process.env.URL || "";
  const d = await fetchFleet("status", { date: today }, { maxAgeMs: 30e3 });
  const fresh = inspActions({ state, today, site, missedCrews: missingCrews(d), withoutPhone: true }), live = new Set(fresh.map((a) => a.key));
  const desk = await deskLoad(); desk.actions = desk.actions || []; let changed = false;
  for (const a of fresh) { const ex = desk.actions.find((x) => x.key === a.key);
    if (ex) { if (ex.status === "ready") { ex.crew = a.crew; if (!(ex.to || []).length && a.to.length) ex.to = a.to; changed = true; } continue; }
    desk.actions.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), agent: "fleet", status: "ready", ...a }); changed = true; }
  for (const x of desk.actions) if (x.status === "ready" && String(x.key).startsWith("act:insp:" + today) && !live.has(x.key)) { x.status = "resolved"; x.note = "Inspected or job done"; x.doneAt = Date.now(); changed = true; }
  if (changed) { desk.actions = desk.actions.slice(0, 200); await deskSave(desk); }
  return { crews: (d.crews || []).length, actions: desk.actions.filter((x) => String(x.key).startsWith("act:insp:" + today)), at: Date.now() };
}

async function fleetAgent({ state, today, nowHM, site }) {
  const st = strongStore(), iss = Object.values((await st.get("insp-issues", { type: "json" })) || {});
  const open = iss.filter((i) => !i.cleared && !i.done), oos = [...new Set(open.filter((i) => i.outOfService).map((i) => i.unit))];
  const fixedToday = iss.filter((i) => (i.cleared && dateToLocal(new Date(i.cleared)).slice(0, 10) === today) || (i.done && dateToLocal(new Date(i.done.at)).slice(0, 10) === today));
  const old = open.filter((i) => Date.now() - (Date.parse(i.opened) || i.firstSeen || Date.now()) > 7 * 864e5);
  const findings = [];
  // crews today with a truck or trailer not inspected: checked from 6 AM (so ready texts close as crews inspect),
  // texts ready from each crew's out-by time, reported at 10 AM; "Check now" on the Inspections page gets them ready any time
  let missed = [], crews = 0, missedCrews = [], inspLive;
  if (nowHM >= "06:00") {
    try { const d = await fetchFleet("status", { date: today }, { maxAgeMs: 10 * 60e3 }); crews = (d.crews || []).length;
      missedCrews = missingCrews(d);
      missed = missedCrews.map((m) => `${m.lead || "Crew"}: ${m.units.join(" & ")}`);
      inspLive = inspActions({ state, today, site, missedCrews, withoutPhone: true }).map((a) => a.key);
    } catch (e) {}
    if (missed.length && nowHM >= "10:00") findings.push({ key: `fleet:missed:${today}`, level: "info", title: `${plural(missed.length, "crew")} not inspected today`, text: missed.slice(0, 10).join("\n"), link: site + "/#inspect" });
  }
  // texts get ready by themselves once a crew should have left: Firehouse crews 6:30 AM, LLC crews 7:30 AM (Julian sends them)
  const outBy = (m) => ((typeof m.llc === "boolean" ? m.llc : isLLCName(state, m.lead) || /llc/i.test(m.truck || "")) ? 7 * 60 + 30 : 6 * 60 + 30);
  const actions = nowHM < "16:00" ? inspActions({ state, today, site, missedCrews: missedCrews.filter((m) => hmMin(nowHM) >= outBy(m)) }) : [];
  // the inspection race: tell CHIEF (and you, in the next brief) whenever someone takes the lead this month
  let race = null; try { race = await inspRace(); } catch (e) {}
  if (race && race.changed) { const c = race.changed;
    findings.push({ key: `fleet:lead:${c.month}:${c.to}:${c.count}`, level: "info", title: `🏆 ${c.to} took the lead in inspections (${c.count} this month)`, text: c.from ? `Passed ${c.from}. Ahead by ${c.margin}.` : `First on the board for ${c.month}.`, link: site + "/#leader" }); }
  if (old.length) findings.push({ key: `fleet:old:${today}`, level: "info", title: `${plural(old.length, "problem")} open more than a week`, text: old.slice(0, 8).map((i) => `${i.unit} · ${i.item}`).join("\n"), link: site + "/#inspect" });
  return { summary: `${plural(open.length, "open problem")}${oos.length ? " · out of service: " + oos.join(", ") : ""} · ${fixedToday.length} fixed today${crews ? ` · ${crews - missed.length}/${crews} crews inspected` : ""}`,
    metrics: [["Not inspected now", missedCrews.length ? missedCrews.map((m) => `${firstName(m.lead)} (${m.units.join(" & ")})`).join(", ") : "none"], ["Open problems", open.length], ["Out of service", oos.length], ["Fixed today", fixedToday.length], ["Open over a week", old.length], ["Crews not inspected", missed.length], ["Inspection leader", race && race.standings.month[0] ? `${race.standings.month[0].name} (${race.standings.month[0].count})` : "–"]], findings, actions, inspLive };
}

async function claimsAgent({ state, today, site }) {
  const st = strongStore(), rv = Object.values((await st.get("reviews", { type: "json" })) || {}), P = (await st.get("progress", { type: "json" })) || { people: {} };
  const ago = (n) => new Date(Date.parse(today + "T12:00:00Z") - n * 864e5).toISOString().slice(0, 10);
  const wk = rv.filter((r) => r.date >= ago(7)), low = wk.filter((r) => r.stars <= 3), m30 = rv.filter((r) => r.date >= ago(30));
  const findings = low.map((r) => ({ key: "rv:low:" + r.key, level: "info", title: `⚠️ ${r.stars}-star review: ${r.name}`, text: `${r.source}${r.job ? " · job #" + r.job : ""}${r.crew && r.crew.length ? "\nCrew: " + r.crew.join(", ") : ""}${r.text ? "\n“" + r.text.slice(0, 200) + "”" : ""}`, link: site + "/#progress" }));
  // gift-card suggestions: the top 5 with 15+ five-star reviews in 30 days and no gift card in the last 30 days
  const tally = {}; for (const r of m30) if (r.stars >= 5) for (const n of r.crew || []) { const k = String(n).replace(/^[\s*]+/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").trim(); if (k) tally[k] = (tally[k] || 0) + 1; }
  const gifted = (name) => Object.values(P.people || {}).some((p) => String(p.name || "").toLowerCase().includes(name.toLowerCase().split(" ")[0]) && (p.gifts || []).some((g) => (g.date || "") >= ago(30)));
  const removed = Object.values(P.removed || {}).map((r) => String(r.name).toLowerCase());
  const top = Object.entries(tally).filter(([n, c]) => c >= 15 && !gifted(n) && !removed.includes(n.toLowerCase())).sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (top.length) findings.push({ key: `rv:gift:${today.slice(0, 7)}:${top.map(([n]) => n).join(",")}`, level: "info", title: `🎁 Gift-card picks: ${top.map(([n]) => n.split(" ")[0]).join(", ")}`, text: top.slice(0, 8).map(([n, c]) => `${n}: ${c} five-star reviews in 30 days`).join("\n"), link: site + "/#progress" });
  const actions = [];
  // thank-you: a new 5-star review (first seen in the last 24 hours) that names the crew → one group text to the crew
  for (const r of rv.filter((x) => +x.stars >= 5 && x.at && Date.now() - x.at < 24 * 3600e3 && (x.crew || []).length)) {
    const to = []; for (const n of r.crew) { const w = crewPhone(state, n); if (w && !to.some((t) => t.phone === w.phone)) to.push(w); } if (!to.length) continue;
    const firsts = to.map((t) => firstName(t.name)); const names = firsts.length > 1 ? firsts.slice(0, -1).join(", ") + " and " + firsts.slice(-1) : firsts[0];
    actions.push({ key: `act:thx:${r.key}`, title: `Thank the crew: 5-star review from ${r.name}`, why: `${r.source || "Review"}${r.job ? " · job #" + r.job : ""} · names ${r.crew.join(", ")}.`, to,
      body: `Great job ${names}! ${r.name} just left you a 5-star review${r.text ? `: "${r.text.slice(0, 160)}${r.text.length > 160 ? "…" : ""}"` : "."} Thank you for taking care of them. - ${signOff(state)}`, link: site + "/#progress" });
  }
  // claim heads-up: a claim CHIEF hasn't seen before → ask the crew lead what happened (the first run only learns what's already there)
  try { const arch = (await st.get("claims-archive", { type: "json" })) || {}, seenK = "claims-seen", seen = (await st.get(seenK, { type: "json" })) || null, nowSeen = {};
    for (const [k, c] of Object.entries(arch)) { nowSeen[k] = 1; if (!seen || seen[k]) continue; const leads = [...new Set([...(c.leads || []), ...(c.people || [])])]; let who = null, lead = "";
      for (const n of leads) { who = crewPhone(state, n); if (who) { lead = n; break; } } if (!who) continue;
      actions.push({ key: `act:claim:${k}`, title: `Ask ${firstName(lead)} about the ${c.customer || "new"} claim`, why: `${c.num || "Claim"}${c.ref ? " · job #" + c.ref : ""}${(c.items || []).length ? " · " + c.items.slice(0, 2).join("; ").slice(0, 120) : ""}. The claim packet is on the Claims page.`, to: [who],
        body: `Hi ${firstName(lead)}, a claim came in on the ${c.customer || ""} job${c.ref ? " (#" + c.ref + ")" : ""}${(c.items || []).length ? ": " + c.items.slice(0, 2).join("; ").slice(0, 140) : ""}. Can you tell me what happened? Any photos from that job would help. Thanks - ${signOff(state)}`, link: site + "/#claims?packet=" + encodeURIComponent(c.num || "") }); }
    await st.setJSON(seenK, nowSeen);
  } catch (e) {}
  let claims7 = 0; try { const c = (await st.get("claims-archive", { type: "json" })) || {}; const isoD = (v) => { v = String(v || ""); if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10); const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };
    claims7 = Object.values(c).filter((x) => isoD(x.received || x.date) >= ago(7)).length; } catch (e) {}
  const avg = wk.length ? (wk.reduce((t, r) => t + (+r.stars || 0), 0) / wk.length).toFixed(1) : "—";
  return { summary: `${plural(wk.length, "review")} this week (avg ${avg}★${low.length ? ", " + low.length + " low" : ""}) · ${plural(claims7, "claim")} in 7 days${top.length ? " · " + top.length + " gift-card pick" + (top.length > 1 ? "s" : "") : ""}`,
    metrics: [["Reviews 7 days", wk.length], ["Average stars", avg], ["Low reviews", low.length], ["Claims 7 days", claims7], ["Gift-card picks", top.length]], findings, actions };
}

async function crewAgent({ state, today, nowHM, site }) {
  const js = (state.jobs || []).filter((j) => j.date === today && !j.gone && !j.smCancelled);
  const sentJobs = js.filter((j) => (j.ckSent || []).some((s) => dateToLocal(new Date(s.t)).slice(0, 10) === today));
  const last = (j) => (j.ckSent || []).slice(-1)[0];
  const opened = sentJobs.filter((j) => (j.ckOpens || []).some((o) => o.t >= last(j).t));
  const answered = sentJobs.filter((j) => (j.checkins || []).some((c) => c.t >= last(j).t));
  const noAns = sentJobs.filter((j) => !answered.includes(j) && j.stage !== "Done" && Date.now() - last(j).t > 60 * 60e3);
  // every check-in that came in today, however it was sent (CHIEF's text, the crew's own link, or the board)
  const todayCk = js.flatMap((j) => (j.checkins || []).filter((c) => c.t && dateToLocal(new Date(c.t)).slice(0, 10) === today).map((c) => ({ j, c })));
  const ckJobs = new Set(todayCk.map((x) => x.j.smNum || x.j.id)).size;
  const help = js.filter((j) => (j.checkins || []).slice(-1).some((c) => (c.help || c.extraTruck) && dateToLocal(new Date(c.t)).slice(0, 10) === today));
  const findings = noAns.map((j) => ({ key: `crew:noans:${j.id}:${last(j).t}`, level: "info", title: `No check-in answer: ${String(j.lead || "crew").split(" ")[0]}`, text: `${j.customer || "Job"}${j.smNum ? " #" + j.smNum : ""} · text sent ${Math.round((Date.now() - last(j).t) / 60000)} min ago`, link: site + "/#jobtrack" }));
  const actions = noAns.map((j) => { const who = crewPhone(state, j.lead); if (!who) return null;
    return { key: `act:ckno:${j.id}:${last(j).t}`, title: `Text ${firstName(j.lead)}: no check-in answer on ${j.customer || "their job"}`, why: `CHIEF's check-in text went out ${Math.round((Date.now() - last(j).t) / 60000)} minutes ago and nobody has answered.`,
      to: [who], body: `Hi ${firstName(j.lead)}, checking in on the ${j.customer || ""} job${j.smNum ? " (#" + j.smNum + ")" : ""}. How's it going? Please reply with an update or tap the check-in link. Thanks! - ${signOff(state)}`, link: site + "/#crewjobs" }; }).filter(Boolean);
  // attendance: at midday for today, and early the next morning for yesterday — people on the schedule who don't show as working
  for (const [d, when] of [[today, nowHM >= "12:00"], [new Date(Date.parse(today + "T12:00:00Z") - 864e5).toISOString().slice(0, 10), nowHM >= "06:30" && nowHM < "12:00"]]) {
    if (!when) continue;
    try { const a = await attendanceCheck(d); if (a.missing.length) findings.push({ key: `crew:att:${d}:${nowHM >= "12:00" && d === today ? "mid" : "am"}`, level: "info", title: `🕒 ${(a.missing.length === 1 ? "1 person" : a.missing.length + " people")} on the ${d === today ? "schedule today" : "schedule yesterday"} didn't show as working`, text: a.missing.slice(0, 10).map((m) => `${m.name}${m.job ? " · " + m.job : ""}`).join("\n") + "\nConfirm each in Crew Progress → Attendance.", link: site + "/#progress" }); } catch (e) {}
  }
  return { summary: [todayCk.length ? `${todayCk.length} check-in${todayCk.length === 1 ? "" : "s"} today from ${ckJobs} job${ckJobs === 1 ? "" : "s"}` : "No check-ins yet today", sentJobs.length ? `${sentJobs.length} texts sent · ${opened.length} opened · ${answered.length} answered` : "", noAns.length ? noAns.length + " no answer after 1 hr" : "", help.length ? help.length + " need help/truck" : ""].filter(Boolean).join(" · "),
    metrics: [["Check-ins today", todayCk.length], ["Texts sent", sentJobs.length], ["Opened", opened.length], ["Answered", answered.length], ["No answer 1 hr+", noAns.length], ["Need help / truck", help.length]], findings, actions };
}

// ---------- Paperwork agent: BOL signatures on every job (read from SmartMoving by the hourly BOL reader) ----------
async function paperworkAgent({ state, today, nowHM, site }) {
  const st = strongStore(), d = await st.get("bol:" + today, { type: "json" }).catch(() => null);
  const findings = [], actions = [], now = Date.now();
  if (!d || !Array.isArray(d.jobs)) return { summary: "No BOLs read yet today", metrics: [["BOLs read", 0]], findings, actions };
  const jobs = d.jobs.map((j) => ({ ...j, ...bolCheck(j, now, false) })), used = jobs.filter((j) => !j.unused);
  const bad = jobs.filter((j) => j.problems), count = (s) => jobs.reduce((t, j) => t + j.checks.filter((c) => c.status === s).length, 0);
  const done = (j) => !!(j.times && j.times.done);
  for (const j of bad) {
    const probs = j.checks.filter((c) => /late|early|missed/.test(c.status));
    const sig = probs.map((c) => c.n + c.status[0]).join(",");
    const who = (c) => (c.who === "crew" ? "crew lead " : c.who === "customer" ? "customer " : "");
    findings.push({ key: `pw:${today}:${j.jobNumber}:${sig}`, level: "info", title: `BOL signature problems: ${j.customer || "#" + j.jobNumber}`,
      text: `#${j.jobNumber}${(j.crew || []).length ? " · " + j.crew[0] : ""}\n` + probs.map((c) => `${c.status === "missed" ? "⛔ missed" : c.status === "early" ? "⏪ too early" : "⏰ late"}: ${who(c)}${c.name}`).join("\n"), link: site + "/#bol" });
    // fix-it text to the crew lead while it can still be fixed: missed signatures, before they leave the customer
    const missed = probs.filter((c) => c.status === "missed"); const lead = (j.crew || [])[0];
    if (missed.length && lead && (!done(j) || now - j.times.done < 90 * 60e3)) {
      const to = crewPhone(state, lead); if (to) {
        const mine = missed.filter((c) => c.who === "crew").map((c) => c.name.replace(/^Walk-through: /, "").replace(/^Contract: read & understood/, "contract box").toLowerCase());
        const cust = missed.filter((c) => c.who !== "crew").map((c) => c.name.replace(/^Walk-through: /, "").replace(/ \(initials\)/, " initials").toLowerCase());
        const parts = [mine.length ? "your " + [...new Set(mine)].join(", ") : "", cust.length ? "the customer's " + [...new Set(cust)].join(", ") : ""].filter(Boolean).join(", and ");
        actions.push({ key: `act:bol:${today}:${j.jobNumber}:${missed.map((c) => c.n).join(",")}`, title: `Text ${firstName(lead)}: BOL signatures missing on ${j.customer || "#" + j.jobNumber}`,
          why: `#${j.jobNumber} · ${missed.length} signature${missed.length === 1 ? "" : "s"} not signed when due (CHIEF read the BOL at ${new Date(d.at).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })}).`, to: [to],
          body: `Hi ${firstName(lead)}, the BOL for ${j.customer || "your job"} (#${j.jobNumber}) is still missing ${parts}. Please get ${missed.length === 1 ? "it" : "them"} signed in SmartMoving ${done(j) ? "before you leave" : "now"}. Thanks! - ${signOff(state)}`, link: site + "/#bol" }); } }
  }
  // end of day: moves done but the BOL was never completed
  if (nowHM >= "18:00") { const open = used.filter((j) => done(j) && j.doc && !j.doc.isComplete);
    if (open.length) findings.push({ key: `pw:open:${today}`, level: "info", title: `${plural(open.length, "BOL")} left open after the move`, text: open.slice(0, 10).map((j) => `${j.customer || "Job"} #${j.jobNumber}${(j.crew || []).length ? " · " + j.crew[0] : ""}`).join("\n"), link: site + "/#bol" }); }
  const ago = Math.round((now - (d.at || 0)) / 60e3);
  return { summary: `${used.length} BOLs in use · ${bad.length ? bad.length + " with problems (" + count("missed") + " missed, " + count("late") + " late, " + count("early") + " too early)" : "all on time so far"} · read ${ago < 60 ? ago + " min" : Math.round(ago / 60) + " hr"} ago`,
    metrics: [["BOLs in use", used.length], ["Jobs with problems", bad.length], ["Missed", count("missed")], ["Late", count("late")], ["Too early", count("early")], ["Not due yet", count("waiting")]], findings, actions };
}

// ---------- Systems agent: is everything CHIEF reads still updating? ----------
async function systemsAgent({ state, today, nowHM, site }) {
  const st = strongStore(), now = Date.now(), findings = [], checks = [];
  const hrs = (t) => (t ? (now - t) / 3600e3 : Infinity), age = (t) => (t ? (hrs(t) < 1 ? Math.round((now - t) / 60e3) + " min" : hrs(t).toFixed(1) + " hr") + " ago" : "never");
  const bol = await st.get("bol:" + today, { type: "json" }).catch(() => null), bAt = bol && bol.at;
  checks.push(["BOL reader", age(bAt)]);
  if (nowHM >= "09:00" && nowHM <= "19:45" && hrs(bAt) > 2) findings.push({ key: `sys:bol:${today}`, level: "info", title: "BOL reader hasn't run in over 2 hours", text: `Last read: ${age(bAt)}. It runs from your Chrome every hour (scheduled task "Read BOL signatures into CHIEF"); check that your work computer is on, Chrome is open and signed in to SmartMoving, and "Require this computer" is on for the task.`, link: site + "/#bol" });
  for (const name of ["WHS", "WHS B", "FHM POD"]) { const v = await st.get("vaults/" + name, { type: "json" }).catch(() => null), t = v && Date.parse(v.updated);
    checks.push([name + " map", age(t)]);
    if (hrs(t) > 14 && nowHM >= "07:00") findings.push({ key: `sys:vault:${name}:${today}`, level: "info", title: `${name} vault map hasn't refreshed since ${t ? new Date(t).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", minute: "2-digit" }) : "ever"}`, text: "The storage refresh runs at 5:37 AM, 11:37 AM and 4:37 PM from the SharePoint sheets.", link: site + "/#vaults" }); }
  const desk = await deskLoad(), errs = Object.entries(desk.status || {}).filter(([id, s]) => id !== "systems" && s && s.ok === false);
  for (const [id, s] of errs) findings.push({ key: `sys:agent:${id}:${today}:${String(s.err || "").slice(0, 40)}`, level: "info", title: `${(AGENTS[id] || {}).short || id} agent hit an error`, text: String(s.err || "unknown error"), link: site + "/#agents" });
  const stale = findings.length;
  return { summary: stale ? `${plural(stale, "thing")} not updating · BOL read ${age(bAt)}` : `All feeds updating · BOL read ${age(bAt)}`, metrics: checks, findings, actions: [] };
}

const RUN = { dispatch: dispatchAgent, fleet: fleetAgent, claims: claimsAgent, crew: crewAgent, paperwork: paperworkAgent, systems: systemsAgent };

// ---------- run the agents (every 15 minutes from the 5-minute cron) and send CHIEF's briefings ----------
export async function runAgents(state, now = new Date()) {
  const local = dateToLocal(now), today = local.slice(0, 10), nowHM = local.slice(11, 16), site = process.env.URL || "";
  const cfg = Object.assign({ am: true, hourly: true, eod: true, urgent: true, amAt: "07:00", eodAt: "18:00" }, (state.settings || {}).agentBriefs || {});
  const desk = await deskLoad(); desk.status = desk.status || {}; desk.filed = desk.filed || {};
  const due = !desk.ranAt || Date.now() - desk.ranAt >= 14 * 60e3;
  const out = { ran: [], briefs: [] };
  if (due) {
    desk.ranAt = Date.now();
    for (const [id, fn] of Object.entries(RUN)) {
      try {
        const r = await fn({ state, today, nowHM, site });
        desk.status[id] = { at: Date.now(), ok: true, summary: r.summary, metrics: r.metrics };
        for (const f of r.findings || []) {
          if (desk.filed[f.key]) continue; desk.filed[f.key] = Date.now();
          fileReport(desk, id, f);
          if (f.level === "urgent" && cfg.urgent) { try { await notify({ kind: "agent-" + id, title: f.title, message: f.text, click: f.link, clickLabel: "Open CHIEF", once: "agent:" + f.key }); } catch (e) {} }
        }
        const fresh = [];
        for (const a of r.actions || []) {
          desk.actions = desk.actions || [];
          { const ex = desk.actions.find((x) => x.key === a.key); if (ex) { if (a.crew && ex.status === "ready") ex.crew = a.crew; continue; } }
          const act = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), agent: id, status: "ready", ...a };
          desk.actions.unshift(act); fresh.push(act);
        }
        if (fresh.length) { const one = fresh.length === 1;
          try { await notify({ kind: "agent-" + id, title: one ? "✋ Ready for your OK: " + fresh[0].title : `✋ ${fresh.length} texts ready for your OK · ${[...new Set(fresh.map((x) => String(x.title).replace(/^Text [^:]+:\s*/, "").replace(/^(TRL|TRK) \d+( & (TRL|TRK) \d+)* /, "crews ").replace(/ on .*$/, "")))].slice(0, 3).join(", ")}`, message: one ? fresh[0].body + "\n\nOpen the Agent Desk to send it from your phone, change it, or skip it." : fresh.map((x) => "• " + x.title).join("\n") + "\n\nOpen the Agent Desk to send them from your phone.", click: site + "/#agents", clickLabel: "Review", once: "acts:" + fresh.map((x) => x.key).join("|").slice(0, 300) }); } catch (e) {} }
        // inspection texts: once the crew has inspected (or their job is done), the ready text closes by itself
        if (id === "fleet" && desk.actions && Array.isArray(r.inspLive)) { const live = new Set(r.inspLive);
          for (const x of desk.actions) if (x.status === "ready" && String(x.key).startsWith("act:insp:" + today) && !live.has(x.key)) { x.status = "resolved"; x.note = "Inspected or job done"; x.doneAt = Date.now(); } }
        // ready actions expire at the end of the day
        if (desk.actions) { for (const x of desk.actions) if (x.status === "ready" && dateToLocal(new Date(x.at)).slice(0, 10) !== today) x.status = "expired"; desk.actions = desk.actions.slice(0, 200); }
        out.ran.push(id);
      } catch (e) { desk.status[id] = { ...(desk.status[id] || {}), at: Date.now(), ok: false, err: String(e.message || e).slice(0, 200) }; }
    }
    for (const [k, t] of Object.entries(desk.filed)) if (Date.now() - t > 40 * 864e5) delete desk.filed[k];
  }

  // briefings: morning, every hour during the work day (only if agents filed something new), end of day
  desk.sent = desk.sent || {};
  const statusLines = () => Object.entries(AGENTS).map(([id, a]) => `${a.icon} ${a.short}: ${(desk.status[id] && desk.status[id].summary) || "no report yet"}`).join("\n");
  const since = (t) => (desk.reports || []).filter((r) => r.at > t);
  const brief = async (key, title, body) => { if (desk.sent[key]) return; desk.sent[key] = Date.now();
    (desk.briefs = desk.briefs || []).unshift({ at: Date.now(), title, text: body }); desk.briefs = desk.briefs.slice(0, 60);
    try { await notify({ kind: "brief", title, message: body.slice(0, 3500), click: site + "/#agents", clickLabel: "Open Agent Desk", once: "brief:" + key }); } catch (e) {}
    out.briefs.push(key); };
  const list = (rs) => rs.slice(0, 12).map((r) => `• ${AGENTS[r.agent] ? AGENTS[r.agent].icon : "•"} ${r.title}`).join("\n") + (rs.length > 12 ? `\n+${rs.length - 12} more on the Agent Desk` : "");
  // 🧠 What stands out: once a day (6:30 AM on), one AI call over the patterns CHIEF finds; it leads the morning brief
  if (cfg.insight !== false && nowHM >= "06:30" && (!desk.insight || desk.insight.day !== today) && (!desk.insightBusy || Date.now() - desk.insightBusy > 10 * 60e3)) {
    desk.insightBusy = Date.now(); await deskSave(desk);
    try { const r = await whatStandsOut(now); desk.insight = { day: today, at: Date.now(), text: r.text, err: r.err, facts: r.facts };
      if (r.text) fileReport(desk, "chief", { level: "info", title: "🧠 What stands out today", text: r.text.replace(/\*\*/g, ""), link: site + "/#agents" }); } catch (e) { desk.insight = { day: today, at: Date.now(), text: "", err: String(e.message || e) }; }
    delete desk.insightBusy;
  }
  if (cfg.am && nowHM >= cfg.amAt && nowHM < "11:00") {
    const night = since(Date.now() - 14 * 3600e3), ins = desk.insight && desk.insight.day === today && desk.insight.text ? "🧠 What stands out:\n" + desk.insight.text.replace(/\*\*/g, "") + "\n\n" : "";
    await brief("am:" + today, "☀️ CHIEF morning brief", `${ins}${statusLines()}${night.length ? "\n\nOvernight:\n" + list(night) : ""}`);
  }
  if (cfg.eod && nowHM >= cfg.eodAt && nowHM < "23:00") {
    const todayRs = (desk.reports || []).filter((r) => dateToLocal(new Date(r.at)).slice(0, 10) === today);
    await brief("eod:" + today, "🌙 CHIEF end-of-day brief", `${statusLines()}${todayRs.length ? `\n\nToday the agents reported ${todayRs.length} thing${todayRs.length === 1 ? "" : "s"}:\n` + list(todayRs) : ""}`);
  }
  const hr = nowHM.slice(0, 2);
  if (cfg.hourly && hr >= "08" && hr <= "17" && nowHM >= cfg.amAt && nowHM < cfg.eodAt) {
    if (!desk.lastDigest) desk.lastDigest = Date.now();
    const lastH = desk.lastDigest, fresh = since(lastH).filter((r) => r.agent !== "chief" && r.level !== "sent");
    if (fresh.length && !desk.sent["hr:" + today + ":" + hr] && Date.now() - lastH > 50 * 60e3) { desk.lastDigest = Date.now(); await brief("hr:" + today + ":" + hr, `🕐 CHIEF hourly: ${fresh.length} update${fresh.length === 1 ? "" : "s"}`, list(fresh)); }
  }
  for (const [k, t] of Object.entries(desk.sent)) if (Date.now() - t > 3 * 864e5) delete desk.sent[k];
  await deskSave(desk);
  return out;
}
