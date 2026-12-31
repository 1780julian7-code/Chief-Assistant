// Endpoints used by the CHIEF web app itself (signed in with CHIEF_PASSWORD).
import { dispatcherName, json, isAppUser, isApiClient, loadState, updateState, mergeStates, dedupeCrew, CORS, fetchEquipment, fetchFleet, fleetEvents, jobChanges, announceJobChanges, rememberCrews, driveData, driveForJob, jobPoints, crewLegPairs, legBetween, dateToLocal, OUT_OF_TOWN_MINS, updateDriveTimes, strongStore, syncInspIssues, fleetPush, recordInspections, inspRace } from "../lib/core.mjs";

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const path = new URL(req.url).pathname.replace(/\/+$/, "");

  if (!process.env.CHIEF_PASSWORD) return json({ error: "Set CHIEF_PASSWORD in Netlify environment variables, then redeploy." }, 500);
  // the API key may read inspections (GET /api/insp) for the scheduled CHIEF watch; everything else here needs the app login
  if (!isAppUser(req) && !(req.method === "GET" && path === "/api/insp" && isApiClient(req)) && !(path === "/api/marketing" && isApiClient(req))) return json({ error: "wrong password" }, 401);

  // GET /api/state → everything.  PUT /api/state {state} → merge and save, returns the merged state.
  if (path === "/api/state") {
    if (req.method === "GET") {
      let { state } = await loadState();
      // Probe only the fields dedupeCrew can mutate; avoid cloning every job and document on each read.
      const crewProbe = { crew: (state.crew || []).map((c) => c && { ...c }), tombstones: { ...state.tombstones } };
      if (dedupeCrew(crewProbe)) ({ state } = await updateState((cur) => { dedupeCrew(cur); }));
      return json({ state, rev: state.rev || 0, ai: !!process.env.ANTHROPIC_API_KEY, push: !!(process.env.NTFY_TOPIC || process.env.TWILIO_ACCOUNT_SID) });
    }
    if (req.method === "PUT") {
      const body = await req.json().catch(() => null);
      if (!body || !body.state) return json({ error: "state required" }, 400);
      let before = null;
      const { state } = await updateState((cur) => {
        before = { jobs: JSON.parse(JSON.stringify(cur.jobs || [])) };
        // SAFEGUARD (12/26 wipe): one save may delete at most 15 items. A device that lost its copy (or a bug) used to
        // send a deletion for everything it had seen, wiping jobs, events, reminders and notes. Bigger deletions are ignored.
        { const inc = body.state.tombstones || {}, old = cur.tombstones || {}, have = new Set(); for (const c of ["events","reminders","notes","crew","emails","duties","docs","tips","jobs"]) for (const it of cur[c] || []) if (it && it.id) have.add(it.id);
          const fresh = Object.keys(inc).filter((id) => have.has(id) && (inc[id] || 0) > (old[id] || 0));
          if (fresh.length > 15) { const keep = {}; for (const [id, t] of Object.entries(inc)) if (!fresh.includes(id)) keep[id] = t; body.state.tombstones = keep; console.log("blocked mass delete of " + fresh.length + " items"); } }
        const merged = mergeStates(cur, body.state);
        Object.keys(cur).forEach((k) => delete cur[k]);
        Object.assign(cur, merged);
      });
      // every save: tell your phone (and Peter's app) what changed on today's and tomorrow's jobs
      // sent in the background so the save answers right away (a slow or busy ntfy is retried without holding CHIEF up)
      { const ch = jobChanges(before, state), set = state.settings || {}; const p = announceJobChanges(ch, set).catch(() => {}); if (context && typeof context.waitUntil === "function") context.waitUntil(p); else await p; }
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
    const pts = {}; for (const j of state.jobs || []) { if (j.date !== today) continue; const p = jobPoints(doc, j); if (p) pts[j.id] = p; }
    // a crew's drop-off → its next job's pick-up (today and tomorrow), for 2nd and 3rd move customer ETAs
    const tmw = dateToLocal(new Date(Date.now() + 864e5)).slice(0, 10), legs = {};
    for (const [a, b] of crewLegPairs((state.jobs || []).filter((j) => j.date === today || j.date === tmw))) { const l = legBetween(doc, a, b); if (l) legs[a.id + ">" + b.id] = l; }
    return json({ jobs: out, pts, legs, threshold: OUT_OF_TOWN_MINS, updated: doc.updated || null, run });
  }

  // /api/otplan → the plan-ahead checklist for out-of-town jobs (fuel card, out-of-town kit, crew told, customer, note), shared by every device
  // /api/ot-hotels → for every out-of-town trip coming up: the route (map points) and hotels within 20 miles of where the crew ends up
  // (OpenStreetMap hotels and motels; each city is looked up once and kept for 2 weeks)
  if (path === "/api/ot-hotels" && req.method === "GET") {
    const { state } = await loadState(), doc = await driveData(), today = dateToLocal(new Date()).slice(0, 10);
    const last = dateToLocal(new Date(Date.now() + 21 * 864e5)).slice(0, 10);
    const key = (x) => String(x || "").toLowerCase().replace(/\s+/g, " ").trim();
    const pt = (c) => { const v = (doc.cities || {})[key(c)]; return v && v.lat != null ? [v.lat, v.lon] : null; };
    const trips = {};
    for (const j of state.jobs || []) { if (!j.date || j.date < today || j.date > last || j.gone || j.smCancelled) continue; const dv = driveForJob(doc, j); if (!dv || dv.mins < OUT_OF_TOWN_MINS) continue;
      const base = String(j.smNum || j.id).split("-")[0]; const t = trips[base] || (trips[base] = { id: "T-" + base, base, customer: j.customer || "", from: dv.from, to: dv.to, a: pt(dv.from), b: pt(dv.to), miles: dv.miles, mins: dv.mins, start: j.date, end: j.date, lead: j.lead || "" });
      if (j.date < t.start) t.start = j.date; if (j.date > t.end) t.end = j.date; if (dv.miles > (t.miles || 0)) { t.miles = dv.miles; t.to = dv.to; t.b = pt(dv.to); }
      // the exact street addresses from SmartMoving: hotels are searched around where the crew actually unloads, not the city center
      // the day that actually unloads far away decides the hotel area (a load day only has the pickup)
      const far = j.fromLL && j.toLL && j.fromLL.lat && j.toLL.lat ? Math.abs(j.fromLL.lat - j.toLL.lat) + Math.abs(j.fromLL.lng - j.toLL.lng) : -1;
      if (j.toAddr && j.toAddr !== j.fromAddr && far > (t.far == null ? -1 : t.far)) { t.far = far; t.fromAddr = j.fromAddr || ""; t.toAddr = j.toAddr; t.stops = j.stops || [];
        if (j.fromLL && j.fromLL.lat) { t.a = [j.fromLL.lat, j.fromLL.lng]; t.exactA = true; } if (j.toLL && j.toLL.lat) { t.b = [j.toLL.lat, j.toLL.lng]; t.exact = true; } } }
    const st = strongStore(), cache = (await st.get("ot-hotels-cache", { type: "json" })) || {}; let changed = false, looked = 0; const errors = [];
    const mi = (a, b) => { const R = 3958.8, r = (d) => d * Math.PI / 180, dl = r(b[0] - a[0]), dn = r(b[1] - a[1]); const x = Math.sin(dl / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
    for (const t of Object.values(trips)) { if (!t.b) continue; const ck = (t.exact ? "@" + t.b[0].toFixed(2) + "," + t.b[1].toFixed(2) : key(t.to)) + "|50";
      if (!cache[ck] || Date.now() - cache[ck].at > 14 * 864e5) { if (looked >= 3) continue; looked++;
        try { const q = `[out:json][timeout:25];(node["tourism"~"^(hotel|motel)$"](around:80467,${t.b[0]},${t.b[1]});way["tourism"~"^(hotel|motel)$"](around:80467,${t.b[0]},${t.b[1]}););out center tags 250;`;
          let r = null; for (const u of ["https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass-api.de/api/interpreter"]) {
            try { r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "CHIEF-dispatch/1.0 (Firehouse Movers)" }, body: "data=" + encodeURIComponent(q) }); if (r.ok) break; errors.push(u.split("/")[2] + " " + r.status); } catch (e) { errors.push(u.split("/")[2] + " failed"); } r = null; }
          if (!r) continue;
          const d = await r.json(); const L = (d.elements || []).map((e) => { const g = e.tags || {}, la = e.lat != null ? e.lat : e.center && e.center.lat, lo = e.lon != null ? e.lon : e.center && e.center.lon; if (la == null || !g.name) return null;
            const addr = [g["addr:housenumber"] && g["addr:street"] ? g["addr:housenumber"] + " " + g["addr:street"] : g["addr:street"], g["addr:city"], g["addr:state"], g["addr:postcode"]].filter(Boolean).join(", ");
            return { name: g.name, kind: g.tourism, brand: g.brand || "", lat: la, lon: lo, address: addr, phone: g.phone || g["contact:phone"] || "", web: g.website || g["contact:website"] || "", stars: g.stars || "" }; }).filter(Boolean);
          cache[ck] = { at: Date.now(), center: t.b, hotels: L }; changed = true; } catch (e) { errors.push("hotel search: " + String(e.message || e).slice(0, 80)); } }
      const c = cache[ck]; if (c) t.hotels = c.hotels.map((h) => ({ ...h, miles: Math.round(mi(t.b, [h.lat, h.lon]) * 10) / 10 })).filter((h) => h.miles <= 50.5).sort((x, y) => x.miles - y.miles).slice(0, 250); }
    if (changed) await st.setJSON("ot-hotels-cache", cache);
    return json({ trips: Object.values(trips).sort((a, b) => a.start.localeCompare(b.start)), errors });
  }
  // /api/todos → dispatch's daily-habit to-dos from Peter's Fleet App (webhook copies + a fresh pull), and closing one from CHIEF
  if (path === "/api/todos") {
    const st = strongStore();
    if (req.method === "GET") { const T = (await st.get("dispatch-todos", { type: "json" })) || {}; let pulled = null, pullErr = "";
      try { const d = await fetchFleet("todos", { status: "all" }, { maxAgeMs: 30000 }); pulled = Array.isArray(d) ? d : (d.todos || d.items || []); } catch (e) { pullErr = String(e.message || e); }
      const map = { ...T }; for (const x of pulled || []) if (x && x.id) map[x.id] = { ...(map[x.id] || {}), ...x, closed: x.status === "closed" || !!x.closedAt };
      const U = (await st.get("usual-trailers", { type: "json" })) || {};
      return json({ ok: true, todos: Object.values(map), pulled: !!pulled, pullErr, usual: U }); }
    const b = await req.json().catch(() => ({}));
    if (b.op === "close" && b.id) { const how = b.how === "dismissed" ? "dismissed" : "done", by = String(b.by || dispatcherName()).slice(0, 60), note = String(b.note || "").slice(0, 300);
      const base = (process.env.FLEET_URL || "https://qoyzbapraaeyngdoptbv.supabase.co").replace(/\/+$/, ""), anon = (process.env.FLEET_ANON || "").trim(), key = (process.env.FLEET_KEY || "").trim();
      let ok = false, err = "";
      const tid = /^\d+$/.test(String(b.id)) ? Number(b.id) : b.id; // the Fleet App wants the to-do id as a number
      for (const body of [{ p: { key, id: tid, how, by, note } }]) {
        try { const r = await fetch(`${base}/rest/v1/rpc/fleet_todo_done`, { method: "POST", headers: { apikey: anon, Authorization: `Bearer ${anon}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
          const t = await r.text(); if (r.ok) { ok = true; break; } err += (err ? " || " : "") + t.slice(0, 700); } catch (e) { err = String(e.message || e); } }
      if (ok) { const T = (await st.get("dispatch-todos", { type: "json" })) || {}; if (T[b.id]) { T[b.id] = { ...T[b.id], closed: true, closedHow: how, closedBy: by, closeNote: note, closedAt: new Date().toISOString() }; await st.setJSON("dispatch-todos", T); } }
      return ok ? json({ ok: true }) : json({ error: "The Fleet App didn't take it: " + err }, 502); }
    if (b.op === "usual" && b.lead && b.trailer) { const U = (await st.get("usual-trailers", { type: "json" })) || {}; U[String(b.lead).slice(0, 60)] = { trailer: String(b.trailer).slice(0, 20), at: Date.now() }; await st.setJSON("usual-trailers", U); return json({ ok: true, usual: U }); }
    return json({ error: "op must be close or usual" }, 400);
  }
  // GET /api/crew-locs → where crews are, from crew leads who tapped "Share my location" on their check-in link (job id → spot)
  if (path === "/api/crew-locs" && req.method === "GET") { const L = (await strongStore().get("crew-locs", { type: "json" })) || {}; return json({ ok: true, locs: L }); }
  // /api/ot-picks → hotels picked for out-of-town trips and your saved hotels (kept on the server, shared with Peter's feed)
  if (path === "/api/ot-picks") {
    const st = strongStore(), D = (await st.get("ot-picks", { type: "json" })) || { picks: {}, saved: [] };
    if (req.method === "GET") return json(D);
    const b = await req.json().catch(() => ({})), s = (v, n) => String(v == null ? "" : v).slice(0, n || 200);
    const H = (h) => ({ name: s(h && h.name, 120), brand: s(h && h.brand, 80), address: s(h && h.address), phone: s(h && h.phone, 40), web: s(h && (h.web || h.website), 300), note: s(h && h.note, 300), lat: +(h && h.lat) || null, lon: +(h && (h.lon || h.lng)) || null, miles: h && h.miles != null ? +h.miles : null });
    if (b.op === "pick" && b.base) D.picks[s(b.base, 20)] = { ...H(b.hotel), at: Date.now() };
    else if (b.op === "unpick" && b.base) delete D.picks[s(b.base, 20)];
    else if (b.op === "save" && b.hotel) { const h = H(b.hotel); if (!D.saved.some((x) => x.name === h.name && x.address === h.address)) D.saved.push({ id: "h" + Date.now() + Math.random().toString(36).slice(2, 6), ...h }); D.saved = D.saved.slice(-300); }
    else if (b.op === "unsave" && b.id) D.saved = D.saved.filter((x) => x.id !== b.id);
    else return json({ error: "op must be pick, unpick, save or unsave" }, 400);
    await st.setJSON("ot-picks", D); return json(D);
  }
  // /api/marketing → Marketing's requests to stop by a move for content (from the Airtable "Marketing stop request" emails).
  // POST {op:"add", text} pastes the email (or the API key adds it); {op:"update", id, ...} assigns a job, cancels or reopens.
  if (path === "/api/marketing") {
    const st = strongStore(), D = (await st.get("mkt-stops", { type: "json" })) || { stops: [] };
    if (req.method === "GET") return json(D);
    const b = await req.json().catch(() => ({})), s = (v, n) => String(v == null ? "" : v).slice(0, n || 300);
    if (b.op === "add") { const r = parseMarketingEmail(String(b.text || ""), b.received);
      if (!r.rec && !r.date) return json({ error: "That doesn't look like a Marketing stop request email (no request link or date found)." }, 400);
      const old = D.stops.find((x) => (r.rec && x.rec === r.rec));
      if (old) { Object.assign(old, { ...r, status: old.status, job: old.job, updatedAt: Date.now() }); }
      else D.stops.push({ id: "m" + Date.now().toString(36), ...r, status: "new", added: Date.now(), updatedAt: Date.now() });
      D.stops = D.stops.slice(-200); await st.setJSON("mkt-stops", D); return json({ ...D, added: !old }); }
    if (b.op === "update" && b.id) { const x = D.stops.find((y) => y.id === b.id); if (!x) return json({ error: "not found" }, 404);
      if (b.status && ["new", "assigned", "canceled", "done"].includes(b.status)) x.status = b.status;
      if (b.job !== undefined) x.job = b.job ? { smNum: s(b.job.smNum, 30), customer: s(b.job.customer, 120), address: s(b.job.address), lead: s(b.job.lead, 80), truck: s(b.job.truck, 40), date: s(b.job.date, 10), time: s(b.job.time, 20), type: s(b.job.type, 80), notes: s(b.job.notes, 600) } : null;
      if (b.cancelReason !== undefined) x.cancelReason = s(b.cancelReason, 600);
      if (b.crewTold !== undefined) x.crewTold = b.crewTold ? Date.now() : 0;
      x.updatedAt = Date.now(); await st.setJSON("mkt-stops", D); return json(D); }
    if (b.op === "remove" && b.id) { D.stops = D.stops.filter((y) => y.id !== b.id); await st.setJSON("mkt-stops", D); return json(D); }
    return json({ error: "op must be add, update or remove" }, 400);
  }
  if (path === "/api/fleet-trips" && req.method === "GET") {
    const FT = (await strongStore().get("fleet-trips", { type: "json" })) || {};
    let apiNote = "", apiCount = 0;
    try { const r = await fetchFleet("trips", {}, { maxAgeMs: 120000 }); const L = (r && (r.trips || (r.data && r.data.trips))) || []; apiCount = L.length; apiNote = "reply keys: " + Object.keys(r || {}).join(",") + (Array.isArray(r) ? " (array of " + r.length + ")" : "") + (r && r.error ? " error: " + String(r.error).slice(0, 120) : "") + (r && r.message ? " message: " + String(r.message).slice(0, 120) : "");
      for (const t of Array.isArray(L) ? L : []) { const id = String(t.id || "").replace(/^T-/, ""); if (id) FT[id] = { ...(FT[id] || {}), ...t, fromApi: true }; } } catch (e) { apiNote = String(e.message || e).slice(0, 200); }
    let hotels = [], hotelsNote = "";
    try { const r = await fetchFleet("hotels", {}, { maxAgeMs: 300000 }); hotels = (r && (r.hotels || (r.data && r.data.hotels))) || []; if (!Array.isArray(hotels)) hotels = []; hotelsNote = "reply keys: " + Object.keys(r || {}).join(",") + (r && r.error ? " error: " + String(r.error).slice(0, 120) : "");
      // rates and office-only notes stay in the Fleet App
      hotels = hotels.slice(0, 300).map(({ rate, rates, price, officeNote, privateNote, office_notes, ...h }) => h); } catch (e) { hotelsNote = String(e.message || e).slice(0, 200); }
    return json({ trips: FT, apiCount, apiNote, hotels, hotelsNote });
  }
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
  //   POST {key, addNote:{text}} | {key, editNote:{id,text}} | {key, deleteNote:id} → your notes on a problem
  //   each change is also pushed to the Fleet App (type "problem", action note | note.edit | note.delete | resolve | reopen, with the problem id)
  if (path === "/api/insp") {
    const store = strongStore(), KEY = "insp-issues";
    const load = async () => (await store.get(KEY, { type: "json" })) || {};
    if (req.method === "POST") {
      const b = await req.json().catch(() => null); if (!b || !b.key) return json({ error: "key required" }, 400);
      const all = await load(), it = all[b.key]; if (!it) return json({ error: "not found" }, 404);
      const by = String(b.by || "Dispatch").slice(0, 40), base = { id: it.id || undefined, unit: it.unit, item: it.item, by };
      let push = null;
      // your own notes on a problem: add, edit, delete (also sent to the Fleet App so Peter's side sees them)
      if (b.addNote && String(b.addNote.text || "").trim()) {
        const n = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text: String(b.addNote.text).trim().slice(0, 600), by, at: Date.now() };
        (it.chiefNotes = it.chiefNotes || []).push(n); push = { action: "note", noteId: n.id, text: n.text, ...base };
      } else if (b.editNote && b.editNote.id) {
        const n = (it.chiefNotes || []).find((x) => x.id === b.editNote.id); if (!n) return json({ error: "note not found" }, 404);
        n.text = String(b.editNote.text || "").trim().slice(0, 600) || n.text; n.edited = Date.now(); push = { action: "note.edit", noteId: n.id, text: n.text, ...base };
      } else if (b.deleteNote) {
        it.chiefNotes = (it.chiefNotes || []).filter((x) => x.id !== b.deleteNote); push = { action: "note.delete", noteId: b.deleteNote, ...base };
      } else if ("done" in b) {
        if (b.done) { it.done = { at: Date.now(), note: String(b.note || "").slice(0, 300), by }; push = { action: "resolve", resolution: it.done.note, ...base }; }
        else { delete it.done; push = { action: "reopen", ...base }; }
      } else return json({ error: "nothing to change" }, 400);
      await store.setJSON(KEY, all);
      let fleet = null; if (push && it.id) { try { fleet = await fleetPush("problem", push); } catch (e) { fleet = { status: 0, body: String(e.message || e) }; } }
      return json({ ok: true, item: it, fleet: fleet ? { sent: fleet.status >= 200 && fleet.status < 300, status: fleet.status } : { sent: false, status: 0 } });
    }
    if (new URL(req.url).searchParams.get("race")) {
      try { await recordInspections((await fleetEvents()).filter((e) => e.event === "inspection").map((e) => e.data || {})); } catch (e) {}
      const r = await inspRace(); return json({ today: r.today, week: r.week, month: r.month, standings: r.standings, leader: r.race.leader, leaderSince: r.race.leaderSince, changes: r.race.changes.slice(0, 40), daily: r.race.daily, winners: r.race.winners });
    }
    if (new URL(req.url).searchParams.get("people")) {
      // who did the inspections: every inspection CHIEF has on record (plus the Fleet App events it has kept) in the last N days
      const daysN = Math.min(365, Math.max(1, +new URL(req.url).searchParams.get("days") || 30)), cut = Date.now() - daysN * 864e5;
      try { await recordInspections((await fleetEvents()).filter((e) => e.event === "inspection").map((e) => e.data || {})); } catch (e) {}
      const log = Object.values((await store.get("insp-log", { type: "json" })) || {}).filter((x) => Date.parse(x.at) >= cut);
      const by = {};
      for (const x of log) { const p = by[x.by] = by[x.by] || { name: x.by, count: 0, trucks: 0, trailers: 0, found: 0, days: new Set(), last: "" };
        p.count++; if (/truck/i.test(x.type) || /^TRK/.test(x.unit)) p.trucks++; else p.trailers++; p.found += x.problems || 0; p.days.add(dateToLocal(new Date(x.at)).slice(0, 10)); if (x.at > p.last) p.last = x.at; }
      const people = Object.values(by).map((p) => ({ ...p, days: p.days.size })).sort((a, b) => b.count - a.count || b.found - a.found);
      const first = log.map((x) => x.at).sort()[0] || "";
      return json({ days: daysN, since: first, total: log.length, people, ...(new URL(req.url).searchParams.get("raw") ? { log } : {}) });
    }
    const q = new URL(req.url).searchParams, date = /^\d{4}-\d{2}-\d{2}$/.test(q.get("date") || "") ? q.get("date") : "";
    const all = await load(); let day = null, err = "";
    try {
      const r = await syncInspIssues(); for (const k of Object.keys(all)) delete all[k]; Object.assign(all, r.all);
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
      return json({ ...data, appEvents: data.events || [], events });
    } catch (e) { return json({ error: String(e.message || e), code: e.code || "error", events }, e.code === "not_configured" ? 503 : 502); }
  }

  return json({ error: "not found" }, 404);
};

export const config = { path: ["/api/state", "/api/ai", "/api/equipment", "/api/fleet", "/api/drive", "/api/otplan", "/api/insp", "/api/fleet-trips", "/api/ot-hotels", "/api/ot-picks", "/api/marketing", "/api/crew-locs", "/api/todos"] };

// "Marketing stop request: Tuesday, December 29 around 1:30 PM" email → the request's fields
function parseMarketingEmail(t, received) {
  const txt = String(t).replace(/\r/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  const get = (label) => { const m = txt.match(new RegExp(label + "\\s*:?\\s*([^\\n]+)", "i")); return m ? m[1].replace(/\s+/g, " ").trim() : ""; };
  const requested = get("Requested") || (txt.match(/Marketing stop request:\s*([^\n]+)/i) || [])[1] || "";
  const M = ["january","february","march","april","may","june","july","august","september","october","november","december"];
  const dm = requested.match(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})/i);
  let date = "";
  if (dm) { const now = received ? new Date(received) : new Date(); let y = now.getFullYear(); const mo = M.indexOf(dm[1].toLowerCase()) + 1;
    if (mo < now.getMonth() + 1 - 2) y++; date = y + "-" + String(mo).padStart(2, "0") + "-" + String(+dm[2]).padStart(2, "0"); }
  const time = (requested.match(/(\d{1,2}(?::\d{2})?\s*[AP]\.?M\.?)/i) || [])[1] || "";
  const mins = +((get("Minutes on site").match(/\d+/) || [])[0] || 0) || 30;
  const rec = (txt.match(/fhm-ops-assign\?r=(rec[A-Za-z0-9]+)/) || txt.match(/[?&]r=(rec[A-Za-z0-9]+)/) || [])[1] || "";
  const assignUrl = (txt.match(/https:\/\/[^\s"'<>]*fhm-ops-assign\?r=rec[A-Za-z0-9]+/) || [])[0] || "";
  const cancelUrl = (txt.match(/https:\/\/[^\s"'<>]*fhm-ops-cancel\?r=rec[A-Za-z0-9]+/) || [])[0] || "";
  const who = (txt.match(/\n\s*([A-Z][A-Za-z .'-]{1,40}?) would like to stop by/) || txt.match(/([A-Z][A-Za-z .'-]{1,40}?) would like to stop by/) || [])[1] || "Marketing";
  return { rec, requested: requested.slice(0, 120), date, time: time.replace(/\./g, "").toUpperCase().replace(/\s+/g, " "), minutes: mins,
    content: get("Content wanted").slice(0, 200), instructions: get("Instructions").slice(0, 600), who: who.trim().slice(0, 60), assignUrl, cancelUrl };
}
