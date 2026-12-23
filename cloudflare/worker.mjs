// CHIEF on Cloudflare Workers: serves the same public/ pages and runs the same netlify/functions handlers, unchanged.
//   • @netlify/blobs is swapped for ./blobs-shim.mjs (D1) in wrangler.toml
//   • settings (API keys, Fleet App keys, ntfy topic…) live in D1's config table, copied once from Netlify by the
//     migration below, and are loaded into process.env, so the code reads them exactly as before
//   • the 5-minute cron runs the same runAlerts() the Netlify schedule ran
import process from "node:process";
import { initBlobs } from "./blobs-shim.mjs";
import * as app from "../netlify/functions/app.mjs";
import * as smlive from "../netlify/functions/smlive.mjs";
import * as checkin from "../netlify/functions/checkin.mjs";
import * as claims from "../netlify/functions/claims.mjs";
import * as confirmations from "../netlify/functions/confirmations.mjs";
import * as devices from "../netlify/functions/devices.mjs";
import * as eqevent from "../netlify/functions/eqevent.mjs";
import * as files from "../netlify/functions/files.mjs";
import * as fleetWebhook from "../netlify/functions/fleet-webhook.mjs";
import * as fuelcards from "../netlify/functions/fuelcards.mjs";
import * as notifications from "../netlify/functions/notifications.mjs";
import * as v1 from "../netlify/functions/v1.mjs";
import * as progress from "../netlify/functions/progress.mjs";
import * as agents from "../netlify/functions/agents.mjs";
import * as forms from "../netlify/functions/forms.mjs";
import * as reviews from "../netlify/functions/reviews.mjs";
import * as sales from "../netlify/functions/sales.mjs";
import * as groupme from "../netlify/functions/groupme.mjs";
import * as bol from "../netlify/functions/bol.mjs";
import * as vaults from "../netlify/functions/vaults.mjs";
import { runAlerts } from "../netlify/functions/alerts.mjs";

const ROUTES = [app, smlive, checkin, claims, confirmations, devices, eqevent, files, fleetWebhook, fuelcards, notifications, v1, vaults, progress, reviews, agents, forms, sales, groupme, bol]
  .flatMap((m) => [].concat((m.config && m.config.path) || []).map((p) => ({ p, h: m.default })));
function route(path) {
  for (const r of ROUTES) {
    if (r.p.endsWith("/*")) { const base = r.p.slice(0, -2); if (path === base || path.startsWith(base + "/")) return r.h; }
    else if (path === r.p) return r.h;
  }
  return null;
}

// settings from D1 → process.env (real Cloudflare variables/secrets win if both are set)
let cfg = { at: 0, keys: [] };
async function setup(env) {
  globalThis.__CHIEF_ENV = env;
  await initBlobs();
  if (Date.now() - cfg.at > 60e3) {
    const r = await env.DB.prepare("SELECT key, value FROM config").all();
    for (const k of cfg.keys) if (!(k in env)) delete process.env[k];
    cfg = { at: Date.now(), keys: [] };
    for (const { key, value } of r.results || []) { if (key in env) continue; process.env[key] = value; cfg.keys.push(key); }
  }
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") process.env[k] = v;
  if (!process.env.URL) process.env.URL = env.PUBLIC_URL || "https://chief-assistant7.netlify.app";
}

const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && a.length > 0 && [...a].every((c, i) => c === b[i]);

// One-time copy from Netlify: Netlify's /api/_migrate sends batches here. The first batch pairs Netlify with this Worker
// (a random token kept on both sides); after that only that token is accepted, so the copy can be re-run to catch up.
async function importBatch(req, env) {
  const b = await req.json().catch(() => null);
  if (!b || typeof b.token !== "string" || b.token.length < 32) return J({ ok: false, error: "bad request" }, 400);
  const have = await env.DB.prepare("SELECT value FROM config WHERE key = '__migrate_token'").first();
  if (have && !same(have.value, b.token)) return J({ ok: false, error: "already paired with another sender" }, 403);
  const stmts = [];
  if (!have) stmts.push(env.DB.prepare("INSERT INTO config (key, value) VALUES ('__migrate_token', ?)").bind(b.token));
  if (b.env && typeof b.env === "object") for (const [k, v] of Object.entries(b.env)) if (/^[A-Z][A-Z0-9_]{1,60}$/.test(k) && typeof v === "string")
    stmts.push(env.DB.prepare("INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(k, v));
  if (stmts.length) await env.DB.batch(stmts);
  const { getStore } = await import("./blobs-shim.mjs");
  let n = 0;
  for (const x of Array.isArray(b.blobs) ? b.blobs : []) {
    if (!x || !x.store || !x.key) continue;
    const st = getStore(String(x.store));
    const value = x.kind === "b64" ? (() => { const bin = atob(x.value); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; })() : String(x.value);
    await st.set(String(x.key), value, { metadata: x.meta || {} }); n++;
  }
  cfg.at = 0; // reload settings on the next request
  return J({ ok: true, saved: n, settings: b.env ? Object.keys(b.env).length : 0 });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        await setup(env);
        if (url.pathname === "/api/_migrate/import" && req.method === "POST") return await importBatch(req, env);
        if (url.pathname === "/api/_health") { const p = await env.DB.prepare("SELECT value FROM config WHERE key = '__primary'").first().catch(() => null); return J({ ok: true, where: "cloudflare", settings: cfg.keys.length, primary: !!(p && p.value === "1"), at: new Date().toISOString() }); }
        // the switch: turn this Worker's 5-minute alerts on (CHIEF's API key, or the copy's pairing token)
        if (url.pathname === "/api/_migrate/primary" && req.method === "POST") {
          const b = await req.json().catch(() => ({})); const have = await env.DB.prepare("SELECT value FROM config WHERE key = '__migrate_token'").first();
          const byKey = same(req.headers.get("x-api-key") || "", process.env.CHIEF_API_KEY || "");
          if (!byKey && (!have || !same(have.value, String(b.token || "")))) return J({ ok: false, error: "not allowed" }, 403);
          await env.DB.prepare("INSERT INTO config (key, value) VALUES ('__primary', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(b.on === false ? "0" : "1").run();
          return J({ ok: true, primary: b.on !== false });
        }
        const h = route(url.pathname);
        if (h) return await h(req, { waitUntil: (p) => ctx.waitUntil(p) });
        return J({ error: "not found" }, 404);
      } catch (e) { return J({ error: String((e && e.message) || e) }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) {
    await setup(env);
    // until the Netlify address points here, Netlify's own 5-minute schedule is still running: don't alert twice
    const on = await env.DB.prepare("SELECT value FROM config WHERE key = '__primary'").first().catch(() => null);
    if (!on || on.value !== "1") { console.log("CHIEF alerts: waiting for the switch from Netlify"); return; }
    ctx.waitUntil(runAlerts().then((r) => console.log("CHIEF alerts", JSON.stringify(r))).catch((e) => console.log("CHIEF alerts failed", String(e && e.message || e))));
  },
};
