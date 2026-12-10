// Fuel cards (QT Fleet Plus / WEX): which truck each card belongs to, restrictions, status, expiry, and where it is now:
// the office (ops desk), the red box (clock-in kiosk), a truck or a job. Shared both ways with Peter's Fleet App.
// Never the account or prefix numbers: anything that looks like a long card / account number is stripped before saving.
//   GET  /api/fuelcards            → { cards:[...], updated }   (?sync=1 reloads everything from the Fleet App first)
//   PUT  /api/fuelcards {cards}    → card details (label, truck, restrictions, status…); where each card is stays server-side
//   POST /api/fuelcards {move:{id, label, action:"out"|"in", truck, jobNum, person, to:"office"|"box"}}
//        → checks the card out/in in the equipment app, records where it is, and tells the Fleet App
//   POST /api/fuelcards {places:[{label, place:"office"|"box"|"truck"|"job", truck, jobNum, by}]} → moves with no equipment app change, tells the Fleet App
//   POST /api/eqlink {key} → the equipment app's linkChief() hands CHIEF its write key, once. The key is kept in Blobs, never in code.
import { json, CORS, isAppUser, isApiClient, fuelCardsDoc, fuelCardMoves, fuelCardsFromFleet, fcClean, equipAppMove } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";
const st = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
const clean = fcClean;
const OWN = ["place", "placeAt", "truck", "jobNum", "by", "via", "note"]; // kept by the server (moves), not by the page's save

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const store = st();
  if (new URL(req.url).pathname === "/api/eqlink") {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = await req.json().catch(() => ({}));
    const key = String(b.key || "");
    if (!/^[A-Za-z0-9]{32,128}$/.test(key)) return json({ ok: false, error: "bad key" }, 400);
    const have = await store.get("eq-write-key", { type: "json" });
    if (have && have.key) return json({ ok: have.key === key, linked: true, note: have.key === key ? "already linked" : "CHIEF is already linked to the equipment app" }, have.key === key ? 200 : 409);
    await store.setJSON("eq-write-key", { key, at: new Date().toISOString() });
    return json({ ok: true, linked: true });
  }
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);

  if (req.method === "GET") {
    const force = new URL(req.url).searchParams.get("sync");
    let sync = null;
    // keep in step with the Fleet App: reload its cards every 10 minutes (its webhook covers everything in between)
    const last = (await store.get("fuel-cards-sync", { type: "json" })) || {};
    if (force || !last.at || Date.now() - Date.parse(last.at) > 10 * 60e3) {
      try {
        sync = await Promise.race([fuelCardsFromFleet(), new Promise((_, rej) => setTimeout(() => rej(new Error("Fleet App was slow")), 7000))]);
        await store.setJSON("fuel-cards-sync", { at: new Date().toISOString(), count: sync.count });
      } catch (e) { sync = { error: String(e.message || e) }; if (!force) await store.setJSON("fuel-cards-sync", { at: new Date().toISOString(), error: sync.error }); }
    }
    const doc = await fuelCardsDoc();
    return json(force ? { ...doc, sync } : doc);
  }

  if (req.method === "PUT") {
    const b = await req.json().catch(() => ({}));
    const doc = await fuelCardsDoc(); const byLabel = new Map((doc.cards || []).map((c) => [String(c.label).toUpperCase(), c]));
    const cards = (Array.isArray(b.cards) ? b.cards : []).slice(0, 100).map((c) => {
      const old = byLabel.get(clean(c.label, 30).toUpperCase()) || {};
      const keep = {}; OWN.forEach((k) => { if (old[k] != null) keep[k] = old[k]; });
      return { label: clean(c.label, 30), vehicle: clean(c.vehicle, 80), restrictions: clean(c.restrictions, 40),
        cardId: /^\d{4}-\d$/.test(String(c.cardId || "")) ? c.cardId : "", expires: clean(c.expires, 20), status: clean(c.status, 30),
        withWho: clean(c.withWho, 60), notes: clean(c.notes, 200), check: clean(c.check, 120), ...keep };
    }).filter((c) => c.label);
    const saved = { cards, updated: new Date().toISOString() };
    await store.setJSON("fuel-cards", saved);
    return json({ ok: true, count: cards.length });
  }

  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (Array.isArray(b.places)) {
      const moves = b.places.slice(0, 50).filter((p) => p && p.label && ["office", "box", "truck", "job"].includes(p.place))
        .map((p) => ({ label: p.label, place: p.place === "truck" && p.jobNum ? "job" : p.place, truck: p.truck, jobNum: p.jobNum, by: p.by || "Dispatch", via: "CHIEF", at: new Date(Date.now() + 1000).toISOString(), push: true }));
      return json({ ok: true, results: await fuelCardMoves(moves) });
    }
    const m = b.move || {};
    const id = String(m.id || ""), action = m.action === "in" ? "in" : m.action === "out" ? "out" : "";
    if (!/^fuelcard-/.test(id) || !action || !m.label) return json({ ok: false, error: "Pick a fuel card and out or in." }, 400);
    const r = await equipAppMove(id, action, m.truck, m.person);
    if (!r.ok) return json({ ok: false, error: r.error || (r.skipped || []).join(", ") || "The equipment app said no.", skipped: r.skipped || [] }, r.error ? 502 : 400);
    const place = action === "out" ? (m.jobNum ? "job" : "truck") : (m.to === "office" ? "office" : "box");
    const res = await fuelCardMoves([{ label: m.label, place, truck: m.truck, jobNum: m.jobNum, by: m.person || "Dispatch", via: "CHIEF", at: new Date(Date.now() + 1000).toISOString(), push: true }]);
    return json({ ok: true, done: r.done, results: res });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/fuelcards", "/api/eqlink"] };
