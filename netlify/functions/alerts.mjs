// Runs every 5 minutes on Netlify. Pushes due reminders, daily duties, upcoming events and emails-to-send
// to your phone (ntfy and/or Twilio SMS), even when the CHIEF page is closed.
import { announceMissedStatus, staleStatus, syncInspIssues, loadState, getJSON, setJSON, notify, localToDate, dateToLocal, fmtTime, fetchEquipment, equipSnap, equipChanges, fuelCardsDoc, fuelCardMoves, fcNorm, updateDriveTimes, driveForJob, fmtDrive, OUT_OF_TOWN_MINS, crewKindOfJob, strongStore } from "../lib/core.mjs";

import { runAgents } from "../lib/agents.mjs";
import { retryPushes, strongStore as _ss } from "../lib/core.mjs";

const isWholeCrew = (n) => /^(the\s+)?(crew|whole crew|all|everyone|team|all crew)$/i.test(String(n || "").trim());

export async function runAlerts(now = new Date()) {
  if (!process.env.NTFY_TOPIC && !process.env.TWILIO_ACCOUNT_SID) return { skipped: "no NTFY_TOPIC or Twilio settings" };
  const { state } = await loadState();
  // first, before anything heavy: statuses that were saved but whose alert never went out
  try { const n = await announceMissedStatus(state, now.getTime()); if (n) console.log("CHIEF alerts: caught up " + n + " missed job status alert(s)"); } catch (e) {}
  const log = await getJSON("pushlog", {});
  const logBefore = JSON.stringify(log);
  const addr = state.settings.address || "Sir";
  const today = dateToLocal(now).slice(0, 10);
  const nowMs = now.getTime();
  const jobs = [];
  const findCrew = (name) => {
    if (!name || isWholeCrew(name)) return null;
    const n = name.toLowerCase();
    return state.crew.find((c) => c.name.toLowerCase() === n) || state.crew.find((c) => c.name.toLowerCase().startsWith(n)) || null;
  };

  for (const r of state.reminders) {
    if (r.done || !r.due) continue;
    const t = localToDate(r.due); if (!t) continue;
    const key = `rem:${r.id}:${r.due}`;
    if (log[key] || t.getTime() > nowMs || nowMs - t.getTime() > 30 * 60e3) continue;
    const c = findCrew(r.crewName);
    let msg = r.text;
    if (c && c.phone) msg += ` — ${c.name} ${c.phone}`;
    if (isWholeCrew(r.crewName)) { const list = state.crew.filter((x) => x.phone).map((x) => `${x.name} ${x.phone}`); if (list.length) msg += `\n${list.join("\n")}`; }
    jobs.push({ key, title: `Reminder - ${fmtTime(r.due)}`, message: msg, callName: c?.name, callPhone: c?.phone });
  }
  for (const d of state.duties) {
    if (!d.time || d.lastDone === today) continue;
    const local = `${today}T${d.time}`; const t = localToDate(local);
    const key = `duty:${d.id}:${today}`;
    if (log[key] || t.getTime() > nowMs || nowMs - t.getTime() > 30 * 60e3) continue;
    jobs.push({ key, title: `Daily duty - ${fmtTime(local)}`, message: d.text });
  }
  for (const e of state.events) {
    if (!e.start) continue;
    const t = localToDate(e.start); if (!t) continue;
    const mins = (t.getTime() - nowMs) / 60e3;
    if (e.remind === "off") continue;
    const lead = e.remind === undefined || e.remind === null || e.remind === "" ? 15 : Number(e.remind) || 0;
    const key = `ev:${String(e.title || "").toLowerCase().trim()}:${e.start}:${lead}`; // copies of the same event = one alert
    if (log[key] || mins > lead || mins < -5) continue;
    jobs.push({ key, title: `${lead >= 1440 ? "Tomorrow" : "Coming up"} - ${fmtTime(e.start)}`, message: `${e.title}${e.owner ? ` (${e.owner})` : ""}${e.location ? ` — ${e.location}` : ""}`, callName: e.customer, callPhone: e.phone });
  }
  for (const m of state.emails) {
    if (m.status === "sent" || !m.sendAt) continue;
    const t = localToDate(m.sendAt); if (!t) continue;
    const key = `em:${m.id}:${m.sendAt}`;
    if (log[key] || t.getTime() > nowMs || nowMs - t.getTime() > 60 * 60e3) continue;
    jobs.push({ key, title: "Time to send an email", message: `${m.subject} → ${m.to || "recipient"}` });
  }

  // End-of-day equipment check: once a day after EQUIPMENT_ALERT_TIME (default 17:00), if anything is overdue or broken
  if (process.env.EQUIPMENT_STATUS_URL) {
    const at = (process.env.EQUIPMENT_ALERT_TIME || "17:00").padStart(5, "0");
    const key = `equip:${today}`;
    const nowHM = dateToLocal(now).slice(11, 16);
    if (!log[key] && nowHM >= at && nowHM < "23:00") {
      try {
        const eq = await fetchEquipment({ maxAgeMs: 0, allowStale: false });
        const late = eq.overdue || [], rep = eq.needsRepair || [];
        if (late.length || rep.length) {
          const lines = late.slice(0, 6).map(o => `${o.name}: ${o.with}, ${o.days} days`).concat(rep.slice(0, 4).map(r => `Repair: ${r.name}${r.note ? " (" + r.note + ")" : ""}`));
          jobs.push({ key, title: `Equipment: ${late.length} overdue, ${rep.length} need repair`, message: lines.join("\n") });
        } else log[key] = nowMs; // all good today, don't check again
      } catch (e) { /* app unreachable: try again next run */ }
    }
  }

  // Every check out, check in and damage report in the equipment app (Settings → Phone alerts → Equipment to turn off)
  if (process.env.EQUIPMENT_STATUS_URL && state.settings.equipAlerts !== false) {
    try {
      const cur = equipSnap(await fetchEquipment({ maxAgeMs: 0, allowStale: false }));
      const prev = await getJSON("equip-snap", null);
      // The equipment app now tells CHIEF the moment something moves (/api/eqevent). This 5-minute check is only the
      // backup for phone alerts: it alerts only if no live update has arrived in the last 24 hours.
      const push = await getJSON("equip-push-at", null);
      const liveOk = push && push.at && nowMs - Date.parse(push.at) < 24 * 3600 * 1000;
      if (prev && !liveOk) { const ch = equipChanges(prev, cur); if (ch) jobs.unshift({ key: `equipmove:${nowMs}`, title: ch.title, message: ch.message }); }
      // fuel cards a crew scans in the equipment app: out → in that truck, back in → red box. Recorded for CHIEF's
      // Fuel Cards page and sent to the Fleet App, unless CHIEF already has the card there (its own moves).
      if (prev && prev.full && cur.full) {
        const lbl = (h) => String(h.item).replace(/^fuel card\s+/i, "").split(" (")[0].trim();
        const backs = Object.entries(prev.held).filter(([k, h]) => /fuel card/i.test(h.item) && !(cur.held[k] && cur.held[k].n >= h.n)).map(([, h]) => h);
        const outs = Object.entries(cur.held).filter(([k, h]) => /fuel card/i.test(h.item) && !(prev.held[k] && prev.held[k].n >= h.n)).map(([, h]) => h);
        if (backs.length || outs.length) {
          const doc = await fuelCardsDoc(); const where = (l) => { const c = (doc.cards || []).find((x) => fcNorm(x.label) === fcNorm(l)); return c ? c.place || "office" : ""; };
          const moves = [
            ...backs.filter((h) => ["truck", "job"].includes(where(lbl(h)))).map((h) => ({ label: lbl(h), place: "box", by: h.who || "", via: "equipment app", push: true })),
            ...outs.filter((h) => ["office", "box", ""].includes(where(lbl(h)))).map((h) => ({ label: lbl(h), place: "truck", truck: h.truck || "", by: h.who || "", via: "equipment app", push: true }))];
          if (moves.length) await fuelCardMoves(moves);
        }
      }
      await setJSON("equip-snap", cur);
    } catch (e) { /* equipment app unreachable: try next run */ }
  }

  const results = [];
  // SmartMoving cancellations and reschedules: compare every SmartMoving job with what CHIEF saw last time.
  //   date changed = rescheduled · in SmartMoving's Cancelled list = cancelled · dropped off today's board = cancelled or moved
  if ((state.settings || {}).alertSmChanges !== false) {
    try {
      const snap = await getJSON("sm-snap", null);
      const cur = {};
      for (const j of state.jobs || []) {
        if (!j.smNum || j.gone) continue;
        const prev = cur[j.smNum]; if (prev && prev.d && !j.date) continue;
        cur[j.smNum] = { d: j.date || "", off: (j.offBoard && j.offBoard.from) || "", x: !!j.smCancelled, c: j.customer || "", t: [j.truck, String(j.lead || "").split(" ")[0]].filter(Boolean).join(" ") };
      }
      const nCur = Object.keys(cur).length, nSnap = snap ? Object.keys(snap).length : 0;
      const day = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
      const minus = (n) => new Date(Date.parse(today + "T12:00:00Z") - n * 864e5).toISOString().slice(0, 10);
      if (snap && nCur >= nSnap * 0.5) { // (a much shorter job list is a data hiccup, not a wave of cancellations)
        const lines = [];
        for (const [no, c] of Object.entries(cur)) {
          const p = snap[no]; if (!p) continue;
          const last = p.d || p.last || p.off || "";
          const who = `${c.c || "Job"} #${no}${c.t ? " (" + c.t + ")" : ""}`;
          // a cancel waits one check (5 minutes): it alerts only if the job is still cancelled then, so a one-off misread of the board stays quiet
          if (c.x && !p.x) { if (p.px) { const d = c.d || c.off || last; if (!d || d >= today) lines.push({ k: "x", m: `❌ Cancelled: ${who}${d ? " · was " + day(d) : ""}` }); } }
          else if (c.d && last && c.d !== last && !c.x) { if (c.d >= today || last >= today) lines.push({ k: "r", m: `📅 Rescheduled: ${who} · ${day(last)} → ${day(c.d)}` }); }
          else if (!c.d && c.off && p.d && !p.off && c.off >= today) lines.push({ k: "o", m: `⚠ Off SmartMoving's board: ${who} was on ${day(c.off)}. Cancelled or moved: you'll get another alert if it shows up on a new day.` });
        }
        if (lines.length) {
          const one = lines.length === 1, k = lines[0].k;
          jobs.push({ key: "smchg:" + nowMs, title: one ? (k === "x" ? "❌ Job cancelled in SmartMoving" : k === "r" ? "📅 Job rescheduled in SmartMoving" : "⚠ Job off SmartMoving's board") : `📋 ${lines.length} SmartMoving job changes`,
            message: lines.slice(0, 10).map((x) => x.m).join("\n") + (lines.length > 10 ? `\n+${lines.length - 10} more` : ""), click: (process.env.URL || "") + "/#crewjobs", clickLabel: "Open Crew Jobs" });
        }
      }
      if (!snap || nCur >= nSnap * 0.5) {
        const keep = {}, cutoff = minus(7);
        for (const [no, c] of Object.entries(cur)) { const p = (snap || {})[no] || {}; const last = c.d || c.off || p.d || p.last || ""; if (last && last < cutoff) continue; const seen = !!(snap && snap[no]), pend = seen && c.x && !p.x && !p.px; keep[no] = { d: c.d, last, off: c.off, x: c.x && !pend }; if (pend) keep[no].px = 1; }
        if (JSON.stringify(keep) !== JSON.stringify(snap)) await setJSON("sm-snap", keep);
      }
    } catch (e) { /* try again next run */ }
  }

  // 3:00 PM: the crew check-ins are lined up in CHIEF (Phone Link needs one tap per crew), tell Julian's phone once
  try { const hm2 = dateToLocal(now).slice(11, 16), day = dateToLocal(now).slice(0, 10);
    if (hm2 >= "15:00" && hm2 < "15:15") { const st0 = await loadState(); const working = new Set((st0.jobs || []).filter((j) => j && !j.gone && j.date === day && j.smNum && !/done/i.test(j.stage || "") && j.lead).map((j) => String(j.lead).split(" ")[0].toLowerCase()));
      if (working.size) await notify({ kind: "checkin", once: "ck3:" + day, title: "🕒 3 PM crew check-ins are ready", message: `${working.size} crew lead${working.size === 1 ? "" : "s"} still working. Open CHIEF on the computer with Phone Link and tap Start: each text opens ready to send.` }); } } catch (e) {}
  // the office computer (CHIEF Live extension) stopped sending SmartMoving updates, or SmartMoving signed out: one alert per outage, 6 AM–9 PM
  try { const st = _ss(), seen = (await st.get("smlive-seen", { type: "json" })) || null, hm = dateToLocal(now).slice(11, 16);
    if (seen && seen.t && hm >= "06:00" && hm <= "21:00") {
      const quiet = nowMs - seen.t > 15 * 60e3, out = seen.signedIn === false && nowMs - (seen.signedOutSince || nowMs) > 3 * 60e3;
      const id = quiet ? "quiet:" + seen.t : out ? "out:" + seen.signedOutSince : "";
      if (id && seen.alerted !== id) { seen.alerted = id; await st.setJSON("smlive-seen", seen);
        await notify({ kind: "live", once: "live:" + id, title: quiet ? "⚠ CHIEF stopped getting SmartMoving updates" : "⚠ SmartMoving is signed out on the office computer",
          message: quiet ? `Nothing from the office computer since ${new Date(seen.t).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })}. It may be off, asleep (lid closed) or Chrome is closed. Job statuses and crews aren't updating until it's back.`
            : "Sign back in to SmartMoving in Chrome on that computer. Job statuses and crews aren't updating until then." }); } } } catch (e) {}
  // the office computer is checking in but no job status has come in for 2 hours while crews are out: one alert per quiet stretch, 6 AM-11 PM
  try { const seen = (await _ss().get("smlive-seen", { type: "json" })) || null, hm = dateToLocal(now).slice(11, 16);
    if (seen && seen.t && nowMs - seen.t <= 15 * 60e3 && seen.signedIn !== false && hm >= "06:00" && hm <= "23:00") {
      const s = staleStatus(state, seen, nowMs);
      if (s) await notify({ kind: "live", once: "stale:" + s.last, title: "⚠ Job statuses may be out of date",
        message: `No job status from SmartMoving since ${new Date(s.last).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })}. Still open in CHIEF: ${s.open.slice(0, 5).map((j) => `${j.customer || "Job"} (${String(j.lead || j.truck || "crew").split(" ")[0]}, ${j.stage})`).join("; ")}. If a crew is already finished, refresh SmartMoving's Dispatch → Monitoring page on the office computer.` }); } } catch (e) {}
  // Fleet App changes to truck/trailer problems: fixed, notes, status, out of service (one alert per check, each change once)
  try {
    const { changes } = await syncInspIssues({ maxAgeMs: 0 });
    const show = changes.filter((c) => c.kind !== "severity");
    // Julian 12/30: "do not alert fleet inspections": problems still sync to the Inspections page, but no alert
    if (show.length && process.env.FLEET_INSP_ALERTS === "1") {
      const ic = { new: "⚠", note: "📝", status: "🔄", oos: "⛔", fixed: "✅", reopened: "↩" };
      const line = (c) => `${ic[c.kind] || "•"} ${c.unit} · ${c.item}: ${c.text}${c.kind === "note" ? ` — “${String(c.to || "").slice(0, 140)}”` : c.kind === "fixed" && c.to ? ` — ${String(c.to).slice(0, 140)}` : c.kind === "status" ? ` (${c.from} → ${c.to})` : c.kind === "new" && c.to ? ` — ${String(c.to).slice(0, 120)}` : ""}`;
      jobs.push({ kind: "fleet-change", key: "inspchg:" + nowMs, title: show.length === 1 ? `${ic[show[0].kind] || "🔧"} Fleet App: ${show[0].unit} ${show[0].kind === "fixed" ? "fixed" : show[0].kind === "note" ? "note added" : "updated"}` : `🔧 ${show.length} Fleet App inspection updates`,
        message: show.slice(0, 8).map(line).join("\n") + (show.length > 8 ? `\n+${show.length - 8} more` : ""), click: (process.env.URL || "") + "/#inspect", clickLabel: "Open Inspections" });
    }
  } catch (e) {}

  // Monday morning: last week's report is ready to print
  try { const wd = new Date(today + "T12:00:00Z").getUTCDay(); if (wd === 1 && dateToLocal(now).slice(11, 16) >= "07:30" && !log["weekly:" + today]) jobs.push({ key: "weekly:" + today, title: "🖨 Weekly report ready", message: "Last week's 5-star reviews, claims, inspections and crew progression, ready to print.", click: (process.env.URL || "") + "/#weekly", clickLabel: "Open the report" }); } catch (e) {}

  // All of today's jobs done: one celebration alert to your phone (again if more jobs are added and finished later)
  try {
    const todays = (state.jobs || []).filter((j) => j.date === today && (j.customer || j.smNum) && !j.gone && !j.smCancelled);
    const g = new Map(); todays.forEach((j) => { const k = j.smNum || j.id; g.set(k, [...(g.get(k) || []), j]); });
    const n = g.size, key = "alldone:" + today + ":" + n;
    if (n && [...g.values()].every((x) => x.every((j) => j.stage === "Done")) && !log[key]) {
      const trucks = new Set(todays.flatMap((j) => [j.truck, j.truck2]).filter(Boolean)).size;
      const last = todays.flatMap((j) => (j.track || []).filter((t) => t.s === "Done" && t.t)).sort((a, b) => b.t - a.t)[0];
      const cheers = ["Crews crushed it today. 💪", "Firehouse strong. Dispatch out! 🔥", "That's a wrap on today's moves! 🎬", "The trucks can rest easy tonight. 🛌"];
      jobs.unshift({ key, title: `🎉 HOORAY! All ${n} job${n === 1 ? "" : "s"} done for today`, message: `${trucks ? trucks + " truck" + (trucks === 1 ? "" : "s") + " · " : ""}${last && last.at ? "last one done at " + last.at + " · " : ""}${cheers[n % cheers.length]}`, click: (process.env.URL || "") + "/#crewjobs", clickLabel: "Open CHIEF" });
    }
  } catch (e) {}

  // Out-of-town moves (2 hours or more between pick-up and drop-off): tell dispatch to have the crew check out a fuel card
  // and an out-of-town kit. Once when a job is first found (up to 10 days ahead), then again at 3 PM the day before.
  if ((state.settings || {}).alertOutOfTown !== false) {
    try {
      const { doc } = await updateDriveTimes(state, { today, budget: 8 });
      doc.alerted = doc.alerted || {}; const crewsBefore = JSON.stringify(doc.crews || {});
      const plus = (n) => new Date(Date.parse(today + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
      const tomorrow = plus(1), soon = plus(10), nowHM = dateToLocal(now).slice(11, 16);
      const day = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
      const line = (j, dv, crew) => `${j.customer || "Job"}${j.smNum ? " #" + j.smNum : ""} · ${day(j.date)} · ${dv.from} → ${dv.to}, about ${fmtDrive(dv.mins)}${dv.miles ? ` (${dv.miles} mi)` : ""}${crew ? " · " + crew : ""}`;
      // Only Firehouse crews get fuel cards (LLC crews pay for their own fuel), so only jobs with a Firehouse crew are sent.
      // A job with no crew yet waits until one is set. A job with several trucks lists just the Firehouse ones.
      const groups = new Map();
      for (const j of state.jobs || []) {
        if (!j.date || j.date < today || j.date > soon || j.gone || /cancel/i.test(String(j.stage || j.status || j.smStatus || ""))) continue;
        const dv = driveForJob(doc, j); if (!dv || dv.mins < OUT_OF_TOWN_MINS) continue;
        const id = (j.smNum || j.id) + ":" + j.date; let g = groups.get(id);
        if (!g) { g = { j, dv, id, fh: [], unknown: 0 }; groups.set(id, g); }
        const k = crewKindOfJob(state, j);
        if (k === "fh") g.fh.push([j.truck, j.lead].filter(Boolean).join(" ") || "Firehouse crew"); else if (k === "unknown") g.unknown++;
        (g.all = g.all || []).push({ k, t: [j.truck, j.lead].filter(Boolean).join(" ") || (k === "unknown" ? "crew not set" : "crew") });
      }
      const fresh = [], dayBefore = [];
      for (const g of groups.values()) {
        if (!g.fh.length) continue;
        g.crew = [...new Set(g.fh)].join(", ");
        if (!doc.alerted["new:" + g.id]) fresh.push(g);
        if (g.j.date === tomorrow && nowHM >= "15:00" && !doc.alerted["eve:" + g.id]) dayBefore.push(g);
      }
      // Crew updates: as the dispatch schedule changes, tell dispatch when the crew or truck on an out-of-town job changes
      // (Firehouse crew added, swapped, or the job handed to an LLC crew), and when a Firehouse out-of-town job comes off the list.
      doc.crews = doc.crews || {};
      const desc = (g) => { const by = { fh: [], llc: [], unknown: [] }; (g.all || []).forEach((x) => { if (!by[x.k].includes(x.t)) by[x.k].push(x.t); });
        return { fh: by.fh.sort(), llc: by.llc.sort(), unk: by.unknown.length }; };
      const say = (d) => [d.fh.length ? "🔥 Firehouse: " + d.fh.join(", ") : "", d.llc.length ? "LLC: " + d.llc.join(", ") : "", d.unk && !d.fh.length && !d.llc.length ? "crew not set" : ""].filter(Boolean).join(" · ") || "crew not set";
      const changes = [];
      const freshIds = new Set(fresh.map((g) => g.id));
      for (const g of groups.values()) {
        const now = desc(g), sig = JSON.stringify(now), was = doc.crews[g.id];
        if (was && was.sig !== sig && !freshIds.has(g.id) && (was.d.fh.length || now.fh.length)) {
          const note = !now.fh.length ? "Now LLC only: no fuel card needed." : !was.d.fh.length ? "Now a Firehouse crew: they need a fuel card and an out-of-town kit." : "Firehouse crew changed: make sure the fuel card goes with the right truck.";
          changes.push(`${line(g.j, g.dv)}\nWas: ${say(was.d)}\nNow: ${say(now)}\n${note}`);
        }
        doc.crews[g.id] = { sig, d: now, name: (g.j.customer || "Job") + (g.j.smNum ? " #" + g.j.smNum : "") };
      }
      for (const [id, was] of Object.entries(doc.crews)) {
        const date = id.split(":").pop();
        if (date < today) { delete doc.crews[id]; continue; }
        if (!groups.has(id) && date <= soon && groups.size /* an empty job list is a data hiccup, not a cancellation */) { if (was.d.fh.length) changes.push(`${was.name || id.replace(/:[^:]+$/, "")} on ${day(date)} is no longer on the out-of-town list (moved, cancelled or the addresses changed).\nWas: ${say(was.d)}`); delete doc.crews[id]; }
      }
      if (changes.length) jobs.push({ key: "otcrew:" + nowMs, title: changes.length === 1 ? "🔄 Out-of-town crew update" : `🔄 ${changes.length} out-of-town crew updates`, message: changes.slice(0, 5).join("\n\n") + (changes.length > 5 ? `\n\n+${changes.length - 5} more` : ""), click: (process.env.URL || "") + "/#outoftown", clickLabel: "Open Out-of-Town Jobs" });
      const crewsChanged = changes.length || JSON.stringify(doc.crews) !== crewsBefore;
      const tail = "\nFirehouse crew: have them check out a fuel card and an out-of-town kit.";
      if (fresh.length === 1) jobs.push({ key: "otown:" + fresh[0].id, title: "🚚 Out-of-town move", message: line(fresh[0].j, fresh[0].dv, fresh[0].crew) + tail, click: (process.env.URL || "") + "/#outoftown", clickLabel: "Open Out-of-Town Jobs" });
      else if (fresh.length > 1) jobs.push({ key: "otown:" + nowMs, title: `🚚 ${fresh.length} out-of-town moves`, message: fresh.slice(0, 8).map((x) => "• " + line(x.j, x.dv, x.crew)).join("\n") + (fresh.length > 8 ? `\n+${fresh.length - 8} more` : "") + tail, click: (process.env.URL || "") + "/#outoftown", clickLabel: "Open Out-of-Town Jobs" });
      if (dayBefore.length) jobs.push({ key: "otowneve:" + today, title: `🚚 Tomorrow: ${dayBefore.length === 1 ? "out-of-town move" : dayBefore.length + " out-of-town moves"}`, message: dayBefore.map((x) => (dayBefore.length > 1 ? "• " : "") + line(x.j, x.dv, x.crew)).join("\n") + "\nMake sure the fuel card and out-of-town kit are checked out tonight.", click: (process.env.URL || "") + "/#outoftown", clickLabel: "Open Out-of-Town Jobs" });
      if (fresh.length || dayBefore.length || crewsChanged) {
        fresh.forEach((x) => { doc.alerted["new:" + x.id] = nowMs; }); dayBefore.forEach((x) => { doc.alerted["eve:" + x.id] = nowMs; });
        for (const k of Object.keys(doc.alerted)) if ((k.split(":").pop() || "") < today) delete doc.alerted[k];
        await strongStore().setJSON("drive-info-v3", doc);
      }
    } catch (e) { /* map lookups unavailable: try again next run */ }
  }

  for (const j of jobs.slice(0, 10)) {
    try { results.push({ key: j.key, sent: await notify(j) }); log[j.key] = nowMs; }
    catch (e) { results.push({ key: j.key, error: String(e.message || e) }); }
  }
  // CHIEF's sub-agents (every 15 min) and the briefings CHIEF sends you from their reports
  try { await retryPushes(); } catch (e) {}
  // hourly backup of CHIEF's data (last 72 hours), so a wipe can be undone from inside CHIEF
  try { const st = _ss(), hr = new Date().toISOString().slice(0, 13), idx = (await st.get("state-backups", { type: "json" })) || [];
    if (!idx.includes(hr)) { const raw = await st.get("state"); if (raw && raw.length > 2000) { await st.set("state-backup:" + hr, raw); idx.push(hr);
      while (idx.length > 72) { const old = idx.shift(); try { await st.delete("state-backup:" + old); } catch (e) {} } await st.setJSON("state-backups", idx); } } } catch (e) {}
  let agentRun = null; try { agentRun = await runAgents(state, now); } catch (e) { agentRun = { error: String(e.message || e) }; }
  // Keep the log small: forget entries older than 3 days.
  for (const [k, t] of Object.entries(log)) if (nowMs - t > 3 * 864e5) delete log[k];
  if (JSON.stringify(log) !== logBefore) await setJSON("pushlog", log);
  return { checked: true, sent: results.length, results, agents: agentRun, addressedTo: addr };
}

export default async () => {
  const r = await runAlerts();
  console.log("CHIEF alerts", JSON.stringify(r));
  return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
};

export const config = { schedule: "*/5 * * * *" };
