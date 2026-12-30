// Receives alerts from the Firehouse Fleet App (Peter's app).
// Peter pastes https://<this site>/api/fleet-webhook into the fleet app under Settings → Connections → Webhooks
// and the secret it shows goes into Netlify as FLEET_WEBHOOK_SECRET.
import crypto from "node:crypto";
import { json, saveFleetEvent, notify, fuelCardMoves, fcClean, equipAppMove, fuelEquipId, FC_TO, recordInspChange, recordInspections, inBackground , strongStore } from "../lib/core.mjs";

const ALERT = { unsafe: "🔴 Out of service", issues: "⚠ Inspection problems", missed: "⚠ Missed inspections", equipment: "📦 Equipment overdue", request: "🧰 Crew request", claim: "🛑 Damage reported", "claim.created": "🛑 Damage reported", test: "✅ Fleet app test", "problem.note": "📝 Fleet App note", "problem.updated": "🔄 Fleet App update", "problem.resolved": "✅ Fixed in the Fleet App", "problem.closed": "✅ Fixed in the Fleet App", "repair.completed": "✅ Repair done", "repair.note": "📝 Repair note", "issue.updated": "🔄 Fleet App update", "issue.resolved": "✅ Fixed in the Fleet App" };

function same(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export default async (req, context) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const secret = process.env.FLEET_WEBHOOK_SECRET;
  if (!secret) return json({ error: "Set FLEET_WEBHOOK_SECRET in Netlify first." }, 503);
  if (!same(req.headers.get("x-fleet-secret"), secret)) return json({ error: "Forbidden" }, 403);
  let msg; try { msg = await req.json(); } catch (e) { return json({ error: "bad JSON" }, 400); }
  const ev = { id: crypto.randomUUID(), event: String(msg.event || ""), sentAt: msg.sentAt || new Date().toISOString(), receivedAt: new Date().toISOString(), source: msg.source || "fleet app", data: msg.data || {} };
  // out-of-town trips: the Fleet App's side of a trip (hotel, crew, notes…) → CHIEF's Out-of-Town Jobs page
  if (/^trips?\./.test(ev.event) || ev.event === "trip") {
    const d = ev.data || {}, list = Array.isArray(d.trips) ? d.trips : [d];
    const { strongStore } = await import("../lib/core.mjs"); const st = strongStore(), FT = (await st.get("fleet-trips", { type: "json" })) || {};
    for (const t of list) { const id = String(t.id || "").replace(/^T-/, ""); if (!id) continue;
      const clean = (v, n = 300) => (v == null ? undefined : String(v).slice(0, n));
      const H = (x) => x && typeof x === "object" ? { name: clean(x.name, 120), city: clean(x.city, 80), address: clean(x.address, 200), phone: clean(x.phone, 30), checkIn: clean(x.checkIn, 20), checkOut: clean(x.checkOut, 20), rooms: x.rooms != null ? +x.rooms || null : undefined, confirmation: clean(x.confirmation, 60) } : null;
      const h = t.hotel && typeof t.hotel === "object" ? H(t.hotel) : t.hotel === null ? null : undefined;
      const hs = Array.isArray(t.hotels) ? t.hotels.slice(0, 6).map(H).filter(Boolean) : t.hotel === null ? null : undefined;
      const cur = FT[id] || {}; FT[id] = { ...cur, ...(h !== undefined ? { hotel: h } : {}), ...(hs !== undefined ? { hotels: hs && hs.length > 1 ? hs : null } : h !== undefined ? { hotels: null } : {}), ...(t.status ? { status: clean(t.status, 40) } : {}), ...(t.notes != null ? { notes: clean(t.notes, 800) } : {}),
        ...(Array.isArray(t.crew) ? { crew: t.crew.slice(0, 20).map((x) => clean(x, 60)) } : {}), ...(Array.isArray(t.trucks) ? { trucks: t.trucks.slice(0, 6).map((x) => clean(x, 20)) } : {}), ...(Array.isArray(t.trailers) ? { trailers: t.trailers.slice(0, 6).map((x) => clean(x, 20)) } : {}),
        ...(t.perDiem != null ? { perDiem: clean(t.perDiem, 60) } : {}), ...(t.fuelCard != null ? { fuelCard: clean(t.fuelCard, 40) } : {}), deleted: ev.event === "trip.deleted" || undefined, by: clean(t.by || d.by, 60), at: ev.sentAt }; }
    await st.setJSON("fleet-trips", FT); await saveFleetEvent(ev);
    return json({ ok: true, trips: list.length });
  }
  // fuel cards: Peter's app moved or changed a card → update CHIEF's Fuel Cards page (never sent back; newest move wins)
  if (/^fuelcard\./.test(ev.event)) {
    const d = ev.data || {};
    const short = /^\d{4}-\d$/.test(String(d.cardNo || "").trim()) ? String(d.cardNo).trim() : ""; // never keep full card numbers
    ev.data = { ...d, cardNo: short, text: fcClean(d.text, 200), note: fcClean(d.note, 200) };
    let res = [];
    try {
      res = await fuelCardMoves([{ label: d.label, cardNo: short, create: true,
        info: { status: d.status, homeTruck: d.homeTruck, restrictions: d.restrictions, cardNo: short },
        place: ev.event === "fuelcard.moved" ? d.to || (d.location && d.location.kind) : "", truck: d.truck, jobNum: d.jobNum, by: d.by, via: d.via || "Fleet App", note: d.note || d.text, at: d.at || ev.sentAt }]);
    } catch (e) { res = [{ ok: false, error: String(e.message || e) }]; }
    await saveFleetEvent(ev);
    // the same move in the Firehouse equipment app: truck / job → checked out, ops desk / red box → checked in.
    // CHIEF already has the card there, so the equipment app's own update back to CHIEF isn't sent to the Fleet App again.
    const r0 = res[0] || {};
    if (ev.event === "fuelcard.moved" && r0.moved && r0.label) {
      const place = FC_TO[d.to || (d.location && d.location.kind)] || "";
      const who = String(d.by || "Fleet App").includes("@") ? String(d.by).split("@")[0].replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : d.by || "Fleet App";
      const eq = place === "truck" || place === "job"
        ? equipAppMove(fuelEquipId(r0.label), "out", d.truck || (d.jobNum ? "Job " + d.jobNum : ""), who, "From the Fleet App" + (d.jobNum ? " · job #" + d.jobNum : ""))
        : place ? equipAppMove(fuelEquipId(r0.label), "in", "", who, place === "box" ? "Red box (Fleet App)" : "Ops desk (Fleet App)") : null;
      if (eq) { const p = eq.catch(() => null); if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; }
    }
    return json({ ok: true, fuelcard: r0 || null });
  }
  await saveFleetEvent(ev);
  // Peter's dispatch to-dos (trailer mismatches, routine habits, call-the-crew reminders): kept for CHIEF's To-Dos page, no phone alert
  if (/^dispatch\.todo/i.test(ev.event || "")) {
    const d = ev.data || {}; if (d.id) { const st = strongStore(), T = (await st.get("dispatch-todos", { type: "json" })) || {};
      T[d.id] = { ...(T[d.id] || {}), ...d, closed: /closed$/i.test(ev.event) || d.status === "closed" || !!d.closedAt, got: Date.now() };
      const cut = Date.now() - 4 * 864e5; for (const k of Object.keys(T)) if ((T[k].got || 0) < cut) delete T[k];
      await st.setJSON("dispatch-todos", T); }
    return json({ ok: true, saved: true });
  }
  if (ev.event === "inspection") { try { await recordInspections([ev.data || {}]); } catch (e) {} }
  // repair notes and fixes on a problem (problem.note, problem.resolved, repair.completed, issue.updated…)
  if (/^(problem|repair|issue|defect)\./i.test(ev.event || "")) {
    let r = null; try { r = await recordInspChange(ev.data || {}, ev.event); } catch (e) {}
    // one alert per note / per fix, with who wrote it and what they said
    // no phone alerts for fleet notes and fixes (they still show on the Inspections page)
    if (r && process.env.FLEET_NOTE_ALERTS === "1") { const it = r.it, site = process.env.URL || "";
      try { await inBackground(context, () => notify({ once: `fleetprob:${r.kind}:${it.id || it.key}:${String(r.text).slice(0, 60)}`, kind: "fleet-change",
        title: r.kind === "fixed" ? `✅ Fixed: ${it.unit} · ${it.item}` : `📝 Fleet note: ${it.unit} · ${it.item}`,
        message: [r.by ? (r.kind === "fixed" ? "Fixed by " : "From ") + r.by : "", r.text ? "“" + r.text + "”" : "", r.kind === "fixed" && it.note ? "Was reported as: " + it.note : ""].filter(Boolean).join("\n"),
        click: site + "/#inspect", clickLabel: "Open Inspections" })); } catch (e) {} }
    if (/^problem\.(note|resolved)$/i.test(ev.event || "")) return json({ ok: true, saved: true });
  }
  // phone alert for the ones that need someone now (every finished inspection is saved but not pushed)
  // truck and trailer problems from inspections (issues, out of service, missed inspections) don't alert: they're saved and shown on
  // the Inspections page. Claims, crew requests and overdue equipment still alert.
  const QUIET = new Set(["issues", "unsafe", "missed"]);
  if (ALERT[ev.event] && !QUIET.has(ev.event)) {
    const d = ev.data || {};
    const isClaim = /claim/i.test(ev.event), site = process.env.URL || "";
    const msg = isClaim ? [[d.customer, d.jobNum || d.job ? "#" + (d.jobNum || d.job) : ""].filter(Boolean).join(" · "), [d.reportedBy || d.by, d.crew && [].concat(d.crew).join(", ")].filter(Boolean).join(" · "), d.description || d.body || d.message, d.items && [].concat(d.items).map((i) => typeof i === "string" ? i : [i.item, i.damage].filter(Boolean).join(" — ")).join("; ")].filter(Boolean).join("\n")
      : [d.title, d.body, d.message].filter(Boolean).join("\n");
    // one alert per truck, per kind of problem, per day (the Fleet App can send the same inspection more than once)
    const day = new Date().toLocaleDateString("en-CA", { timeZone: process.env.CHIEF_TIMEZONE || "America/Chicago" });
    const once = isClaim ? "" : `fleet:${ev.event}:${String(d.unit || d.title || "").toUpperCase()}:${day}`;
    try { await inBackground(context, () => notify({ once, kind: isClaim ? "claim" : "fleet-" + ev.event, title: ALERT[ev.event] + (isClaim && d.customer ? ": " + d.customer : "") + (d.unit ? " · " + d.unit : ""), message: msg || ev.event, click: site ? site + (isClaim ? "/#claims" : "/#inspect") : "", clickLabel: isClaim ? "Open claims" : "Open Inspections" })); } catch (e) {}
  }
  return json({ ok: true });
};

export const config = { path: "/api/fleet-webhook" };
