// Fuel cards (QT Fleet Plus / WEX): which truck each card belongs to, restrictions, status and expiry.
// Never the account or prefix numbers: anything that looks like a long card / account number is stripped before saving.
//   GET /api/fuelcards → { cards:[...], updated }     PUT /api/fuelcards {cards:[...]}
import { json, CORS, isAppUser, isApiClient } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";
const st = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
const clean = (v, n = 120) => String(v == null ? "" : v).replace(/\d[\d\s-]{6,}\d/g, "").replace(/\s+/g, " ").trim().slice(0, n);
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);
  const store = st();
  if (req.method === "GET") return json((await store.get("fuel-cards", { type: "json" })) || { cards: [], updated: null });
  if (req.method === "PUT") {
    const b = await req.json().catch(() => ({}));
    const cards = (Array.isArray(b.cards) ? b.cards : []).slice(0, 100).map((c) => ({
      label: clean(c.label, 30), vehicle: clean(c.vehicle, 80), restrictions: clean(c.restrictions, 40),
      cardId: /^\d{4}-\d$/.test(String(c.cardId || "")) ? c.cardId : "", expires: clean(c.expires, 20), status: clean(c.status, 30),
      withWho: clean(c.withWho, 60), notes: clean(c.notes, 200), check: clean(c.check, 120) })).filter((c) => c.label);
    const doc = { cards, updated: new Date().toISOString() };
    await store.setJSON("fuel-cards", doc);
    return json({ ok: true, count: cards.length });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/fuelcards"] };
