// Every phone alert CHIEF has sent (ntfy), newest first, for the 🔔 Alerts page.
//   GET  /api/notifications          → { alerts:[{id,title,message,click,at,ok}] }
//   POST /api/notifications {test:1} → sends a test alert to your phone
import { json, CORS, isAppUser, isApiClient, notify, alertLog, TZ, fleetPush, ALERT_CATS, alertPrefs, saveAlertPrefs } from "../lib/core.mjs";
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);
  // storage sizes (no values), to see what makes the app slow
  if (req.method === "GET" && new URL(req.url).searchParams.get("diag") === "sizes" && isAppUser(req)) {
    const D = globalThis.__CHIEF_ENV && globalThis.__CHIEF_ENV.DB; if (!D) return json({ error: "no db" });
    const a = await D.prepare("SELECT b.store, b.key, b.parts, length(b.value) AS head, (SELECT SUM(length(p.value)) FROM blob_parts p WHERE p.store=b.store AND p.key=b.key) AS rest FROM blobs b ORDER BY (COALESCE(length(b.value),0)+COALESCE((SELECT SUM(length(p.value)) FROM blob_parts p WHERE p.store=b.store AND p.key=b.key),0)) DESC LIMIT 25").all();
    return json({ sizes: (a.results || []).map((r) => ({ k: r.store + "/" + r.key, kb: Math.round(((r.head || 0) + (r.rest || 0)) / 1024), parts: r.parts })) });
  }
  // one-time: bring back the items deleted at 10:37 on 12/26 from the copy saved before it (state-restore-1226)
  if (req.method === "POST" && new URL(req.url).searchParams.get("diag") === "restore1226" && isAppUser(req)) {
    const { updateState, strongStore } = await import("../lib/core.mjs");
    const old = await strongStore().get("state-restore-1226", { type: "json" }); if (!old) return json({ error: "no copy" }, 404);
    const cut = Date.parse("2026-12-26T16:37:00Z"), now = Date.now(), back = {};
    const { state } = await updateState((cur) => { cur.tombstones = cur.tombstones || {};
      for (const c of ["events","reminders","notes","crew","emails","duties","docs","tips","jobs"]) { const have = new Set((cur[c] || []).map((x) => x.id)); cur[c] = cur[c] || [];
        for (const it of old[c] || []) { if (!it || !it.id || have.has(it.id)) continue; const t = cur.tombstones[it.id] || 0; if (t && t < cut) continue;
          delete cur.tombstones[it.id]; cur[c].push({ ...it, updatedAt: now }); back[c] = (back[c] || 0) + 1; } } });
    return json({ back, jobs: state.jobs.length, events: state.events.length, crew: state.crew.length });
  }
  if (req.method === "GET" && new URL(req.url).searchParams.get("diag") === "jobs" && isAppUser(req)) {
    const { loadState, jobChangeFeed } = await import("../lib/core.mjs"); const { state } = await loadState(); const feed = await jobChangeFeed();
    const ids = [...new Set(feed.map((e) => e.id).filter(Boolean))].slice(0, 400);
    const tb = state.tombstones || {}; const hit = ids.map((id) => tb[id] || 0);
    const hist = {}; hit.forEach((t) => { const k = t ? new Date(t).toISOString().slice(0, 13) : "none"; hist[k] = (hist[k] || 0) + 1; });
    const D = globalThis.__CHIEF_ENV.DB; const row = await D.prepare("SELECT ver, parts, updated FROM blobs WHERE store='chief' AND key='state'").first();
    const rm = {}; feed.forEach((e) => { const k = String(e.t || "").slice(0, 16) + " " + e.kind; rm[k] = (rm[k] || 0) + 1; });
    return json({ feedKinds: rm, feedIds: ids.length, tombHist: hist, row, feedLatest: feed.slice(0, 3).map((e) => ({ t: e.t, id: e.id, kind: e.kind, date: e.date })) });
  }
  if (req.method === "GET") return json({ alerts: (await alertLog()).slice().reverse(), topic: process.env.NTFY_TOPIC || "", cats: ALERT_CATS, prefs: await alertPrefs(true), sms: !!(process.env.TWILIO_ACCOUNT_SID && process.env.ALERT_PHONE) });
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (b.prefs && typeof b.prefs === "object") { if (!isAppUser(req)) return json({ error: "sign in to CHIEF" }, 401); return json({ ok: true, prefs: await saveAlertPrefs(b.prefs) }); }
    if (!b.test) return json({ error: "nothing to do" }, 400);
    // {fleet:1}: a test event to Peter's Fleet App webhook, to check the URL and signature
    if (b.fleet) { const at = Date.now(); const r = await fleetPush("alert", { test: true, alert: { id: "test-" + at.toString(36), at: new Date(at).toISOString(), title: "CHIEF test alert for the Fleet App", message: "Test from CHIEF: if this shows in the Fleet App, the webhook and signature work.", link: "" } }); return json({ ok: !!r && r.status >= 200 && r.status < 300, push: r || "FLEET_PUSH_URL not set" }); }
    const site = process.env.URL || "";
    const sent = await notify({ title: "🔔 CHIEF test alert", message: "If you can see this, CHIEF alerts reach your phone. Tap to open the Alerts page. (" + new Date().toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", second: "2-digit" }) + ")", click: site ? site + "/#alerts" : "", clickLabel: "Open alerts" });
    return json({ ok: true, sent });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/notifications"] };
