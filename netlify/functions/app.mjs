// Endpoints used by the CHIEF web app itself (signed in with CHIEF_PASSWORD).
import { json, isAppUser, loadState, updateState, mergeStates, dedupeCrew, CORS, fetchEquipment, fetchFleet, fleetEvents, jobChanges, announceJobChanges, rememberCrews, driveData, driveForJob, dateToLocal, OUT_OF_TOWN_MINS, updateDriveTimes, strongStore } from "../lib/core.mjs";

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const path = new URL(req.url).pathname.replace(/\/+$/, "");

  if (!process.env.CHIEF_PASSWORD) return json({ error: "Set CHIEF_PASSWORD in Netlify environment variables, then redeploy." }, 500);
  if (!isAppUser(req)) return json({ error: "wrong password" }, 401);

  // GET /api/state → everything.  PUT /api/state {state} → merge and save, returns the merged state.
  if (path === "/api/state") {
    if (req.method === "GET") {
      let { state } = await loadState();
      if (dedupeCrew(JSON.parse(JSON.stringify(state)))) ({ state } = await updateState((cur) => { dedupeCrew(cur); }));
      return json({ state, rev: state.rev || 0, ai: !!process.env.ANTHROPIC_API_KEY, push: !!(process.env.NTFY_TOPIC || process.env.TWILIO_ACCOUNT_SID) });
    }
    if (req.method === "PUT") {
      const body = await req.json().catch(() => null);
      if (!body || !body.state) return json({ error: "state required" }, 400);
      let before = null;
      const { state } = await updateState((cur) => {
        before = { jobs: JSON.parse(JSON.stringify(cur.jobs || [])) };
        const merged = mergeStates(cur, body.state);
        Object.keys(cur).forEach((k) => delete cur[k]);
        Object.assign(cur, merged);
      });
      // every save: tell your phone (and Peter's app) what changed on today's and tomorrow's jobs
      try { await announceJobChanges(jobChanges(before, state), state.settings || {}); } catch (e) {}
      // keep who worked each job (6 months), so a claim that comes in weeks later still shows its crew
      try { await rememberCrews(state); } catch (e) {}
      return json({ state, rev: state.rev });
    }
  }

  // POST /api/ai → forwards a Messages API request to Anthropic, so the key never reaches the browser.
  if (path === "/api/ai" && req.method === "POST") {
    if (!process.env.ANTHROPIC_API_KEY) return json({ error: "AI is off: add ANTHROPIC_API_KEY in Netlify." }, 501);
    const body = await req.json().catch(() => ({}));
    const payload = {
      model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
      max_tokens: Math.min(Number(body.max_tokens) || 1500, 4000),
      messages: Array.isArray(body.messages) ? body.messages : [],
    };
    if (body.system) payload.system = String(body.system).slice(0, 20000);
    if (Array.isArray(body.tools) && body.tools.length) payload.tools = body.tools;
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({ error: "bad response from Anthropic" }));
    return json(data, r.ok ? 200 : r.status === 429 ? 429 : 502);
  }

  // GET /api/drive → drive time between pick-up and drop-off for upcoming jobs (out-of-town moves are 2 hr or more)
  if (path === "/api/drive" && req.method === "GET") {
    const { state } = await loadState();
    const today = dateToLocal(new Date()).slice(0, 10), out = {};
    let run = null;
    if (new URL(req.url).searchParams.get("run")) { const r = await updateDriveTimes(state, { today, budget: 6 }); run = { lookups: r.lookups, errors: r.errors, cities: Object.keys(r.doc.cities || {}).length, pairs: Object.keys(r.doc.pairs || {}).length }; }
    const doc = await driveData();
    for (const j of state.jobs || []) { if (!j.date || j.date < today) continue; const dv = driveForJob(doc, j); if (dv) out[j.id] = { ...dv, outOfTown: dv.mins >= OUT_OF_TOWN_MINS }; }
    return json({ jobs: out, threshold: OUT_OF_TOWN_MINS, updated: doc.updated || null, run });
  }

  // /api/otplan → the plan-ahead checklist for out-of-town jobs (fuel card, out-of-town kit, crew told, customer, note), shared by every device
  if (path === "/api/otplan") {
    const store = strongStore(), KEY = "ot-plan";
    if (req.method === "GET") return json({ plan: (await store.get(KEY, { type: "json" })) || {} });
    if (req.method === "POST") {
      const b = await req.json().catch(() => null);
      if (!b || !b.id || typeof b.patch !== "object") return json({ error: "id and patch required" }, 400);
      const plan = (await store.get(KEY, { type: "json" })) || {};
      const cur = plan[b.id] || {}, next = { ...cur };
      for (const k of ["fuel", "kit", "crew", "cust", "hotel"]) if (k in b.patch) next[k] = !!b.patch[k];
      if ("note" in b.patch) next.note = String(b.patch.note || "").slice(0, 500);
      next.at = new Date().toISOString(); next.date = String(b.date || cur.date || "").slice(0, 10);
      plan[b.id] = next;
      const cutoff = dateToLocal(new Date(Date.now() - 14 * 864e5)).slice(0, 10);
      for (const [k, v] of Object.entries(plan)) if (v.date && v.date < cutoff) delete plan[k];
      await store.setJSON(KEY, plan);
      return json({ ok: true, item: next });
    }
  }

  // GET /api/equipment → live status from the Firehouse equipment app
  if (path === "/api/equipment" && req.method === "GET") {
    try { return json(await fetchEquipment({ maxAgeMs: new URL(req.url).searchParams.get("fresh") ? 0 : 60000 })); }
    catch (e) { return json({ error: String(e.message || e), code: e.code || "error" }, e.code === "not_configured" ? 503 : 502); }
  }

  // GET /api/fleet → trucks, trailers, today's crews and inspections, hookups, equipment from the Fleet App,
  // plus the alerts it pushed to /api/fleet-webhook. ?what=crews&date=2026-12-04 for another day.
  // /api/insp → inspection history and repairs.
  //   GET ?date=YYYY-MM-DD → that day's crews and whether each truck/trailer was inspected (from the Fleet App), plus every
  //     problem CHIEF has seen (kept here, so it stays after the Fleet App clears it), each Open / Completed / Cleared in Fleet App
  //   POST {key, done:true|false, note, by} → mark a problem complete (with what was done) or undo
  if (path === "/api/insp") {
    const store = strongStore(), KEY = "insp-issues";
    const load = async () => (await store.get(KEY, { type: "json" })) || {};
    if (req.method === "POST") {
      const b = await req.json().catch(() => null); if (!b || !b.key) return json({ error: "key required" }, 400);
      const all = await load(), it = all[b.key]; if (!it) return json({ error: "not found" }, 404);
      if (b.done) it.done = { at: Date.now(), note: String(b.note || "").slice(0, 300), by: String(b.by || "").slice(0, 40) }; else delete it.done;
      await store.setJSON(KEY, all); return json({ ok: true, item: it });
    }
    const q = new URL(req.url).searchParams, date = /^\d{4}-\d{2}-\d{2}$/.test(q.get("date") || "") ? q.get("date") : "";
    const all = await load(); let day = null, err = "";
    try {
      const now = await fetchFleet("status", {}, { maxAgeMs: 60000 });
      const seen = new Set();
      for (const u of now.units || []) for (const p of u.problems || []) {
        const k = `${u.id}|${p.item}|${p.opened || ""}`; seen.add(k);
        const it = all[k] || (all[k] = { key: k, unit: u.id, type: u.type, item: p.item, opened: p.opened || "", firstSeen: Date.now() });
        Object.assign(it, { note: p.note || "", severity: p.severity || "", priority: p.priority || "", fleetStatus: p.status || "Open", lastSeen: Date.now(), outOfService: !!u.outOfService, inspectedBy: (u.lastInspection && u.lastInspection.by) || it.inspectedBy || "" });
        delete it.cleared;
      }
      for (const it of Object.values(all)) if (!seen.has(it.key) && !it.cleared) it.cleared = Date.now();
      const cut = Date.now() - 120 * 864e5; for (const [k, it] of Object.entries(all)) if ((it.done ? it.done.at : it.cleared || it.lastSeen || 0) < cut) delete all[k];
      await store.setJSON(KEY, all);
      if (date) { const d = await fetchFleet("status", { date }, { maxAgeMs: 300000 }); day = { date, crews: d.crews || [] }; }
    } catch (e) { err = String(e.message || e); }
    return json({ day, issues: Object.values(all).sort((a, b) => String(b.opened || "").localeCompare(String(a.opened || ""))), error: err });
  }

  if (path === "/api/fleet" && req.method === "GET") {
    const q = new URL(req.url).searchParams;
    const events = (await fleetEvents()).filter((e) => !/^fuelcard\./.test(e.event || "")).slice(0, 50);
    try {
      const extra = q.get("date") ? { date: q.get("date") } : {};
      const data = await fetchFleet(q.get("what") || "status", extra, { maxAgeMs: q.get("fresh") ? 0 : 60000 });
      return json({ ...data, events });
    } catch (e) { return json({ error: String(e.message || e), code: e.code || "error", events }, e.code === "not_configured" ? 503 : 502); }
  }

  return json({ error: "not found" }, 404);
};

export const config = { path: ["/api/state", "/api/ai", "/api/equipment", "/api/fleet", "/api/drive", "/api/otplan", "/api/insp"] };
