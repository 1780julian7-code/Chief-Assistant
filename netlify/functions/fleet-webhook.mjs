// Receives alerts from the Firehouse Fleet App (Peter's app).
// Peter pastes https://<this site>/api/fleet-webhook into the fleet app under Settings → Connections → Webhooks
// and the secret it shows goes into Netlify as FLEET_WEBHOOK_SECRET.
import crypto from "node:crypto";
import { json, saveFleetEvent, notify } from "../lib/core.mjs";

const ALERT = { unsafe: "🔴 Out of service", issues: "⚠ Inspection problems", missed: "⚠ Missed inspections", equipment: "📦 Equipment overdue", request: "🧰 Crew request", claim: "🛑 Damage reported", test: "✅ Fleet app test" };

function same(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const secret = process.env.FLEET_WEBHOOK_SECRET;
  if (!secret) return json({ error: "Set FLEET_WEBHOOK_SECRET in Netlify first." }, 503);
  if (!same(req.headers.get("x-fleet-secret"), secret)) return json({ error: "Forbidden" }, 403);
  let msg; try { msg = await req.json(); } catch (e) { return json({ error: "bad JSON" }, 400); }
  const ev = { id: crypto.randomUUID(), event: String(msg.event || ""), sentAt: msg.sentAt || new Date().toISOString(), receivedAt: new Date().toISOString(), source: msg.source || "fleet app", data: msg.data || {} };
  await saveFleetEvent(ev);
  // phone alert for the ones that need someone now (every finished inspection is saved but not pushed)
  if (ALERT[ev.event]) {
    const d = ev.data || {};
    try { await notify({ title: ALERT[ev.event] + (d.unit ? " · " + d.unit : ""), message: [d.title, d.body, d.message].filter(Boolean).join("\n") || ev.event }); } catch (e) {}
  }
  return json({ ok: true });
};

export const config = { path: "/api/fleet-webhook" };
