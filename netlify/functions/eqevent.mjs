// POST /api/eqevent {key, events:[...]} ← the equipment app (Google), the moment a crew checks something
// out or in, reports damage, undoes a move, or an admin marks gear fixed. CHIEF then:
//   • sends the phone alert right away (and logs it on CHIEF's Alerts page / Peter's Fleet App, like every alert)
//   • keeps the last 300 equipment events for CHIEF
//   • fuel cards: out → in that truck, back in → red box on CHIEF's Fuel Cards page, sent to the Fleet App right away
//     (the 5-minute check in alerts.mjs does the same as a backup; neither repeats a move CHIEF already has)
// Auth: the same private key the equipment app's linkChief() handed CHIEF (kept in Blobs as "eq-write-key").
// The 5-minute check in alerts.mjs stays as a backup: it only alerts if these live updates stop arriving.
import { json, CORS, notify, inBackground, loadState, fuelCardsDoc, fuelCardMoves, fcNorm } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";

const st = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
const clean = (v, n = 120) => String(v == null ? "" : v).replace(/\d[\d\s-]{9,}\d/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const ACTIONS = ["out", "in", "damaged", "undo", "fixed"];

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "use POST" }, 405);
  const body = await req.json().catch(() => ({}));
  const store = st();
  const link = await store.get("eq-write-key", { type: "json" });
  if (!link || !link.key || String(body.key || "") !== link.key) return json({ ok: false, error: "not linked" }, 401);

  const events = (Array.isArray(body.events) ? body.events : []).slice(0, 40).map((e) => ({
    t: clean(e.t, 40) || new Date().toISOString(),
    a: ACTIONS.includes(e.a) ? e.a : "",
    id: clean(e.id, 60),
    name: clean(e.name, 100),
    who: clean(e.who, 60),
    truck: clean(e.truck, 40),
    n: Math.max(1, Math.min(999, Math.floor(Number(e.n) || 1))),
    note: clean(e.note, 200),
  })).filter((e) => e.a && e.name);
  if (!events.length) return json({ ok: true, sent: [] });

  // remember them (newest first) and that live updates are working
  const now = new Date().toISOString();
  try {
    const log = (await store.get("equip-events", { type: "json" })) || [];
    await store.setJSON("equip-events", events.slice().reverse().concat(log).slice(0, 300));
    await store.setJSON("equip-push-at", { at: now });
  } catch (e) {}

  // fuel cards: record where each one went and tell the Fleet App (skipped when CHIEF already has it there, e.g. its own moves)
  try {
    const fc = events.filter((e) => /fuel card/i.test(e.name) && (e.a === "out" || e.a === "in"));
    if (fc.length) {
      const doc = await fuelCardsDoc();
      const lbl = (e) => String(e.name).replace(/^fuel card\s+/i, "").split(" (")[0].trim();
      const where = (l) => { const c = (doc.cards || []).find((x) => fcNorm(x.label) === fcNorm(l)); return c ? c.place || "office" : ""; };
      const moves = fc.filter((e) => (e.a === "in" ? ["truck", "job"] : ["office", "box", ""]).includes(where(lbl(e))))
        .map((e) => ({ label: lbl(e), place: e.a === "in" ? "box" : "truck", truck: e.a === "out" ? e.truck : "", by: e.who, via: "equipment app", at: e.t, push: true }));
      if (moves.length) await fuelCardMoves(moves);
    }
  } catch (e) {}

  // phone alert (Settings → Phone alerts → Equipment turns these off)
  let state = {};
  try { ({ state } = await loadState()); } catch (e) {}
  if (state && state.settings && state.settings.equipAlerts === false) return json({ ok: true, sent: ["equipment alerts off"] });

  const tz = process.env.CHIEF_TIMEZONE || "America/Chicago";
  const time = (t) => { try { return new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz }); } catch (e) { return ""; } };
  const q = (n) => (n > 1 ? " ×" + n : "");
  const fuel = (e) => /fuel card/i.test(e.name);
  const line = (e) => {
    const who = e.who || "?";
    if (e.a === "out") return `${fuel(e) ? "⛽" : "📤"} Out: ${e.name}${q(e.n)} — ${who}${e.truck ? " (" + e.truck + ")" : ""}`;
    if (e.a === "in") return fuel(e) ? `🔴 ${e.name} back in the red box — returned by ${who}` : `📥 Back: ${e.name}${q(e.n)} — ${who}`;
    if (e.a === "damaged") return `⚠️ Damaged: ${e.name} — ${who}${e.note ? ": " + e.note : ""}`;
    if (e.a === "undo") return `↩ Undone: ${e.name} — ${who}`;
    return `🔧 Fixed: ${e.name}`;
  };
  const verb = { out: "checked out", in: "checked in", damaged: "reported damage on", undo: "undid", fixed: "marked fixed" };
  const first = events[0];
  const sameMove = events.every((e) => e.a === first.a && e.who === first.who);
  const title = events.length === 1 || sameMove
    ? `${first.a === "damaged" ? "⚠️" : first.a === "in" ? "📥" : first.a === "fixed" ? "🔧" : first.a === "undo" ? "↩" : fuel(first) ? "⛽" : "📤"} ${first.who || "Crew"} ${verb[first.a]} ${events.length === 1 ? first.name : events.length + " items"}`
    : `Equipment: ${events.length} updates`;
  const message = events.map(line).join("\n") + `\n${time(first.t)}`;
  // answer the equipment app right away; the phone alert goes out in the background
  let sent = ["sending"];
  await inBackground(context, async () => { try { sent = await notify({ title, message, kind: "equipment" }); } catch (e) { sent = ["notify failed: " + String(e.message || e)]; } });
  return json({ ok: true, sent });
};

export const config = { path: "/api/eqevent" };
