// Fuel cards (QT Fleet Plus / WEX): which truck each card belongs to, restrictions, status and expiry.
// Never the account or prefix numbers: anything that looks like a long card / account number is stripped before saving.
//   GET /api/fuelcards → { cards:[...], updated }     PUT /api/fuelcards {cards:[...]}
//   POST /api/fuelcards {move:{id, action:"out"|"in", truck, person}} → puts a fuel card in a truck (or back in the red box)
//        through the equipment app, so crews, Peter and CHIEF all see the same thing.
//   POST /api/eqlink {key} → the equipment app's linkChief() hands CHIEF its write key, once. The key is kept in Blobs, never in code.
import { json, CORS, isAppUser, isApiClient } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";
const st = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
const clean = (v, n = 120) => String(v == null ? "" : v).replace(/\d[\d\s-]{6,}\d/g, "").replace(/\s+/g, " ").trim().slice(0, n);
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
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const m = b.move || {};
    const id = String(m.id || ""), action = m.action === "in" ? "in" : m.action === "out" ? "out" : "";
    if (!/^fuelcard-/.test(id) || !action) return json({ ok: false, error: "Pick a fuel card and out or in." }, 400);
    const link = await store.get("eq-write-key", { type: "json" });
    if (!link || !link.key) return json({ ok: false, error: "CHIEF isn't linked to the equipment app yet. In Apps Script, run linkChief once." }, 503);
    const base = (process.env.EQUIPMENT_STATUS_URL || "").trim();
    if (!base) return json({ ok: false, error: "EQUIPMENT_STATUS_URL is missing in Netlify." }, 503);
    const u = new URL(base); const exec = u.origin + u.pathname;
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 20000);
    try {
      const r = await fetch(exec, { method: "POST", redirect: "follow", headers: { "content-type": "application/json" }, signal: ac.signal,
        body: JSON.stringify({ key: link.key, action, ids: [id], truck: clean(m.truck, 40), person: clean(m.person, 60) || "Dispatch", notes: action === "out" ? "Put in truck from CHIEF" : "Back in the red box (CHIEF)" }) });
      const text = await r.text(); let d; try { d = JSON.parse(text); } catch (e) { return json({ ok: false, error: /<html/i.test(text) ? "The equipment app needs its new version deployed (Deploy › Manage deployments)." : "The equipment app's answer wasn't readable." }, 502); }
      if (!d.ok) return json({ ok: false, error: d.error || "The equipment app said no." }, 400);
      const skipped = (d.result && d.result.skipped) || [];
      return json({ ok: !skipped.length || !!(d.result.done && d.result.done.length), done: (d.result && d.result.done) || [], skipped });
    } catch (e) { return json({ ok: false, error: e.name === "AbortError" ? "The equipment app (Google) was slow. Try again." : String(e.message || e) }, 502); }
    finally { clearTimeout(timer); }
  }
  if (req.method === "GET") return json((await store.get("fuel-cards", { type: "json" })) || { cards: [], updated: null });
  if (req.method === "PUT") {
    const b = await req.json().catch(() => ({}));
    const cards = (Array.isArray(b.cards) ? b.cards : []).slice(0, 100).map((c) => ({
      label: clean(c.label, 30), vehicle: clean(c.vehicle, 80), restrictions: clean(c.restrictions, 40),
      cardId: /^\d{4}-\d$/.test(String(c.cardId || "")) ? c.cardId : "", expires: clean(c.expires, 20), status: clean(c.status, 30),
      withWho: clean(c.withWho, 60), notes: clean(c.notes, 200), check: clean(c.check, 120),
      place: c.place === "box" ? "box" : "office", placeAt: isNaN(Date.parse(c.placeAt || "")) ? "" : new Date(c.placeAt).toISOString() })).filter((c) => c.label);
    const doc = { cards, updated: new Date().toISOString() };
    await store.setJSON("fuel-cards", doc);
    return json({ ok: true, count: cards.length });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/fuelcards", "/api/eqlink"] };
