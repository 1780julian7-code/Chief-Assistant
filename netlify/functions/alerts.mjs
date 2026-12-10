// Runs every 5 minutes on Netlify. Pushes due reminders, daily duties, upcoming events and emails-to-send
// to your phone (ntfy and/or Twilio SMS), even when the CHIEF page is closed.
import { loadState, getJSON, setJSON, notify, localToDate, dateToLocal, fmtTime, fetchEquipment, equipSnap, equipChanges, fuelCardsDoc, fuelCardMoves, fcNorm } from "../lib/core.mjs";

const isWholeCrew = (n) => /^(the\s+)?(crew|whole crew|all|everyone|team|all crew)$/i.test(String(n || "").trim());

export async function runAlerts(now = new Date()) {
  if (!process.env.NTFY_TOPIC && !process.env.TWILIO_ACCOUNT_SID) return { skipped: "no NTFY_TOPIC or Twilio settings" };
  const { state } = await loadState();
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
    const key = `ev:${e.id}:${e.start}:${lead}`;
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
  for (const j of jobs.slice(0, 10)) {
    try { results.push({ key: j.key, sent: await notify(j) }); log[j.key] = nowMs; }
    catch (e) { results.push({ key: j.key, error: String(e.message || e) }); }
  }
  // Keep the log small: forget entries older than 3 days.
  for (const [k, t] of Object.entries(log)) if (nowMs - t > 3 * 864e5) delete log[k];
  if (JSON.stringify(log) !== logBefore) await setJSON("pushlog", log);
  return { checked: true, sent: results.length, results, addressedTo: addr };
}

export default async () => {
  const r = await runAlerts();
  console.log("CHIEF alerts", JSON.stringify(r));
  return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
};

export const config = { schedule: "*/5 * * * *" };
