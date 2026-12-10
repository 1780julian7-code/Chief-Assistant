// One-time move to Cloudflare: sends CHIEF's saved data (both blob stores) and its settings to the new Cloudflare Worker,
// in batches, so nothing is lost. Only for someone with CHIEF's API key, and only to CHIEF's own Worker address.
//   POST /api/_migrate {target:"https://chief-firehouse.<account>.workers.dev", cursor:0}  (x-api-key: CHIEF_API_KEY)
//   → {next, sent, total, worker}; call again with cursor = next until next is null.
import crypto from "node:crypto";
import { getStore } from "@netlify/blobs";
import { json, isApiClient } from "../lib/core.mjs";
const STORES = ["chief", "chief-files"];
const PREFIXES = /^(CHIEF_|FLEET_|NTFY_|TWILIO_|ANTHROPIC_|EQUIPMENT_|SIMPLEMDM_|SPOTIFY_|MS_|MICROSOFT_|OUTLOOK_|GOOGLE_|SMARTMOVING_|OPENAI_)/;
const st = (n) => { try { return getStore({ name: n, consistency: "strong" }); } catch (e) { return getStore(n); } };
export default async (req) => {
  if (req.method !== "POST") return json({ error: "use POST" }, 405);
  if (!isApiClient(req)) return json({ error: "API key required" }, 401);
  const b = await req.json().catch(() => ({}));
  const target = String(b.target || "").replace(/\/+$/, "");
  if (!/^https:\/\/chief-(assistant|firehouse)\.[a-z0-9-]+\.workers\.dev$/.test(target)) return json({ error: "target must be CHIEF's Cloudflare Worker (https://chief-firehouse.<account>.workers.dev)" }, 400);
  const main = st("chief");
  let tok = await main.get("migrate-token", { type: "json" });
  if (!tok || !tok.token) { tok = { token: crypto.randomBytes(32).toString("hex"), at: new Date().toISOString() }; await main.setJSON("migrate-token", tok); }
  const keys = [];
  for (const s of STORES) { const { blobs } = await st(s).list(); for (const x of blobs) if (!(s === "chief" && x.key === "migrate-token")) keys.push([s, x.key]); }
  keys.sort((a, c) => (a[0] + "/" + a[1]).localeCompare(c[0] + "/" + c[1]));
  const cursor = Math.max(0, Number(b.cursor) || 0);
  const batch = []; let size = 0, i = cursor;
  for (; i < keys.length && batch.length < 40 && size < 2_500_000; i++) {
    const [s, key] = keys[i];
    const r = await st(s).getWithMetadata(key, { type: "arrayBuffer" });
    if (!r || r.data == null) continue;
    const buf = Buffer.from(r.data);
    const isText = s !== "chief-files";
    const value = isText ? buf.toString("utf8") : buf.toString("base64");
    batch.push({ store: s, key, kind: isText ? "text" : "b64", value, meta: r.metadata || {} }); size += value.length;
  }
  const env = {};
  if (cursor === 0 || b.withSettings) for (const [k, v] of Object.entries(process.env)) if (PREFIXES.test(k) && typeof v === "string") env[k] = v;
  const r = await fetch(target + "/api/_migrate/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tok.token, env: Object.keys(env).length ? env : undefined, blobs: batch }) });
  const worker = await r.json().catch(() => ({ status: r.status }));
  return json({ next: i < keys.length ? i : null, sent: batch.length, total: keys.length, settingsSent: Object.keys(env), worker }, r.ok ? 200 : 502);
};
export const config = { path: "/api/_migrate" };
