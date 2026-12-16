// CHIEF's sub-agents. Each agent watches one area, files what it finds on CHIEF's Agent Desk, and CHIEF turns the desk
// into your briefings (morning, hourly, end of day) on top of the urgent alerts it already sends once.
//   Dispatch agent         SmartMoving jobs today, crews done, cancels/reschedules, out-of-town moves
//   Fleet agent            truck/trailer problems open, fixed, out of service, missed inspections
//   Claims & Reviews agent claims (and who did the job), low reviews, gift-card suggestions for top reviewers
//   Crew agent             check-in texts sent / opened / answered, crews that haven't answered
// The agents are rule-based (no AI cost). When ANTHROPIC_API_KEY is set they can be given AI write-ups later.
import { strongStore, dateToLocal, fetchFleet, notify, AGENTS, deskLoad, deskSave, fileReport, inspRace } from "./core.mjs";
import { attendanceCheck } from "../functions/progress.mjs";
import { whatStandsOut } from "./insights.mjs";

const day = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
// ---------- actions the agents get ready for your OK (texts go out from your own phone when you approve them) ----------
const firstName = (n) => String(n || "").replace(/^\*/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").trim().split(/\s+/)[0] || "";
function crewPhone(state, name) {
  const want = String(name || "").replace(/^\*/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").trim().toLowerCase(); if (!want) return null;
  const [f, l] = want.replace(/\./g, "").split(/\s+/);
  const list = (state.crew || []).filter((c) => c && c.phone);
  const hit = list.find((c) => String(c.name).toLowerCase() === want) || list.find((c) => String(c.short || "").toLowerCase() === want)
    || list.find((c) => { const p = String(c.name).toLowerCase().replace(/\./g, "").split(/\s+/); return p[0] === f && (!l || (p[1] || "").startsWith(l[0])); });
  return hit ? { name: hit.name, phone: hit.phone } : null;
}
const signOff = (state) => ((state.settings || {}).name && !/^sir$/i.test(state.settings.name) ? state.settings.name : "Julian") + ", Firehouse dispatch";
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
  return { summary: all.length ? `${done} of ${plural(all.length, "job")} done today · ${moving} in progress · ${waiting} not started · ${tomorrow} tomorrow` : `No jobs today · ${tomorrow} tomorrow`,
    metrics: [["Jobs today", all.length], ["Done", done], ["In progress", moving], ["Not started", waiting], ["Tomorrow", tomorrow], ["Cancelled (today/tomorrow)", cancelled]], findings };
}

async function fleetAgent({ state, today, nowHM, site }) {
  const st = strongStore(), iss = Object.values((await st.get("insp-issues", { type: "json" })) || {});
  const open = iss.filter((i) => !i.cleared && !i.done), oos = [...new Set(open.filter((i) => i.outOfService).map((i) => i.unit))];
  const fixedToday = iss.filter((i) => (i.cleared && dateToLocal(new Date(i.cleared)).slice(0, 10) === today) || (i.done && dateToLocal(new Date(i.done.at)).slice(0, 10) === today));
  const old = open.filter((i) => Date.now() - (Date.parse(i.opened) || i.firstSeen || Date.now()) > 7 * 864e5);
  const findings = [];
  // crews today with a truck or trailer not inspected (after 9 AM)
  let missed = [], crews = 0, missedCrews = [];
  if (nowHM >= "09:00") {
    try { const d = await fetchFleet("status", { date: today }, { maxAgeMs: 10 * 60e3 }); crews = (d.crews || []).length;
      missedCrews = (d.crews || []).filter((c) => (c.trailer && !c.trailerInspected) || (c.truck && !/llc/i.test(c.truck) && !c.truckInspected)).map((c) => ({ lead: c.lead || "", units: [c.trailer && !c.trailerInspected ? c.trailer : "", c.truck && !/llc/i.test(c.truck) && !c.truckInspected ? c.truck : ""].filter(Boolean) }));
      missed = (d.crews || []).filter((c) => (c.trailer && !c.trailerInspected) || (c.truck && !/llc/i.test(c.truck) && !c.truckInspected)).map((c) => `${c.lead || "Crew"}: ${[c.trailer && !c.trailerInspected ? c.trailer : "", c.truck && !/llc/i.test(c.truck) && !c.truckInspected ? c.truck : ""].filter(Boolean).join(" & ")}`);
    } catch (e) {}
    if (missed.length && nowHM >= "10:00") findings.push({ key: `fleet:missed:${today}`, level: "info", title: `${plural(missed.length, "crew")} not inspected today`, text: missed.slice(0, 10).join("\n"), link: site + "/#inspect" });
  }
  const actions = [];
  if (nowHM >= "10:00" && nowHM < "16:00") for (const m of missedCrews) { const who = crewPhone(state, m.lead); if (!who || !m.units.length) continue;
    // skip a crew whose job is already done today: an inspection text then is just noise
    const f = firstName(m.lead).toLowerCase(), done = (state.jobs || []).filter((j) => j.date === today && firstName(j.lead).toLowerCase() === f);
    if (done.length && done.every((j) => j.stage === "Done")) continue;
    actions.push({ key: `act:insp:${today}:${m.lead}`, title: `Text ${firstName(m.lead)}: ${m.units.join(" & ")} not inspected yet`, why: `It's after 10 AM and the Fleet App has no inspection today for ${m.units.join(" and ")}.`,
      to: [who], body: `Hi ${firstName(m.lead)}, the Fleet App doesn't show an inspection yet today for ${m.units.join(" and ")}. Please do it as soon as you can safely stop. Thanks! - ${signOff(state)}`, link: site + "/#inspect" }); }
  // the inspection race: tell CHIEF (and you, in the next brief) whenever someone takes the lead this month
  let race = null; try { race = await inspRace(); } catch (e) {}
  if (race && race.changed) { const c = race.changed;
    findings.push({ key: `fleet:lead:${c.month}:${c.to}:${c.count}`, level: "info", title: `🏆 ${c.to} took the lead in inspections (${c.count} this month)`, text: c.from ? `Passed ${c.from}. Ahead by ${c.margin}.` : `First on the board for ${c.month}.`, link: site + "/#leader" }); }
  if (old.length) findings.push({ key: `fleet:old:${today}`, level: "info", title: `${plural(old.length, "problem")} open more than a week`, text: old.slice(0, 8).map((i) => `${i.unit} · ${i.item}`).join("\n"), link: site + "/#inspect" });
  return { summary: `${plural(open.length, "open problem")}${oos.length ? " · out of service: " + oos.join(", ") : ""} · ${fixedToday.length} fixed today${crews ? ` · ${crews - missed.length}/${crews} crews inspected` : ""}`,
    metrics: [["Open problems", open.length], ["Out of service", oos.length], ["Fixed today", fixedToday.length], ["Open over a week", old.length], ["Crews not inspected", missed.length], ["Inspection leader", race && race.standings.month[0] ? `${race.standings.month[0].name} (${race.standings.month[0].count})` : "–"]], findings, actions };
}

async function claimsAgent({ today, site }) {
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
  let claims7 = 0; try { const c = (await st.get("claims-archive", { type: "json" })) || {}; const isoD = (v) => { v = String(v || ""); if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10); const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };
    claims7 = Object.values(c).filter((x) => isoD(x.received || x.date) >= ago(7)).length; } catch (e) {}
  const avg = wk.length ? (wk.reduce((t, r) => t + (+r.stars || 0), 0) / wk.length).toFixed(1) : "—";
  return { summary: `${plural(wk.length, "review")} this week (avg ${avg}★${low.length ? ", " + low.length + " low" : ""}) · ${plural(claims7, "claim")} in 7 days${top.length ? " · " + top.length + " gift-card pick" + (top.length > 1 ? "s" : "") : ""}`,
    metrics: [["Reviews 7 days", wk.length], ["Average stars", avg], ["Low reviews", low.length], ["Claims 7 days", claims7], ["Gift-card picks", top.length]], findings };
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

const RUN = { dispatch: dispatchAgent, fleet: fleetAgent, claims: claimsAgent, crew: crewAgent };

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
        for (const a of r.actions || []) {
          desk.actions = desk.actions || [];
          if (desk.actions.some((x) => x.key === a.key)) continue;
          const act = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), agent: id, status: "ready", ...a };
          desk.actions.unshift(act);
          try { await notify({ kind: "agent-" + id, title: "✋ Ready for your OK: " + a.title, message: a.body + "\n\nOpen the Agent Desk to send it from your phone, change it, or skip it.", click: site + "/#agents", clickLabel: "Review", once: "act:" + a.key }); } catch (e) {}
        }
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
    const lastH = desk.lastDigest, fresh = since(lastH).filter((r) => r.agent !== "chief");
    if (fresh.length && !desk.sent["hr:" + today + ":" + hr] && Date.now() - lastH > 50 * 60e3) { desk.lastDigest = Date.now(); await brief("hr:" + today + ":" + hr, `🕐 CHIEF hourly: ${fresh.length} update${fresh.length === 1 ? "" : "s"}`, list(fresh)); }
  }
  for (const [k, t] of Object.entries(desk.sent)) if (Date.now() - t > 3 * 864e5) delete desk.sent[k];
  await deskSave(desk);
  return out;
}
