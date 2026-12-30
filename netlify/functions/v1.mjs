// CHIEF public API: /api/v1/*   Auth: CHIEF_API_KEY via x-api-key header, Bearer token, or ?key=
import {
  json, CORS, COLS, isApiClient, loadState, updateState, buildItem, briefingText,
  jobFromPayload, classifyJob, ownerFor, confirmationEmail, localToDate, dateToLocal, uid, getJSON, setJSON,
  currentJobRows, fetchEquipment, equipmentLine, isFleetReader, fleetFeed, fetchIpads, ipadUpdateStatus, jobChangeFeed,
  storageMap, custConfData, confForJob, storageForJob, checkinsOf, podWhere, alertLog, forFleet, claimsData, claimJobs, crewHistory,
  driveData, driveForJob, cityState, OUT_OF_TOWN_MINS, isAppUser, strongStore,
} from "../lib/core.mjs";

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/v1\/?/, "").replace(/\/+$/, "").split("/").filter(Boolean);
  const [a, b] = parts;

  // GET /api/v1/fleet?date=YYYY-MM-DD → crews, trucks, trailers and jobs for the Fleet App (read-only key)
  if (a === "fleet") {
    if (!process.env.CHIEF_FLEET_KEY && !process.env.CHIEF_API_KEY) return json({ error: "set CHIEF_FLEET_KEY in Netlify" }, 503);
    if (!isFleetReader(req) && !isAppUser(req)) return json({ error: "missing or wrong API key" }, 401);
    if (req.method !== "GET") return json({ error: "use GET" }, 405);
    if (b === "ipads") {
      try { const r = await fetchIpads({ fresh: url.searchParams.get("fresh") === "1" }); const devices = ipadUpdateStatus(r.devices); return json({ ...r, devices, count: devices.length, needUpdate: devices.filter((d) => d.update === "available").length }); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    // GET /api/v1/fleet/changes?since=ISO-time → every job change (new, removed, moved, status, crew), newest first
    if (b === "changes") {
      const since = url.searchParams.get("since"), list = await jobChangeFeed();
      const events = since ? list.filter((e) => e.t > since) : list.slice(0, 100);
      return json({ ok: true, source: "CHIEF", asOf: new Date().toISOString(), count: events.length, events });
    }
    const d = url.searchParams.get("date"), day = /^\d{4}-\d{2}-\d{2}$/.test(d || "") ? d : dateToLocal(new Date()).slice(0, 10);
    const asOf = new Date().toISOString();
    // GET /api/v1/fleet/alerts?since=ISO-time → the same alerts CHIEF sends to Julian's phone, newest first
    if (b === "alerts") {
      const since = Date.parse(url.searchParams.get("since") || "") || 0;
      const alerts = (await alertLog()).filter((a) => a.at > since && forFleet(a.title) && a.kind !== "job" && a.kind !== "claim" && !/^(job status|crew change|new job|job off the schedule|job moved|job update|\d+ job updates)$/i.test(a.title)).reverse().slice(0, 200).map((a) => ({ id: a.id, at: new Date(a.at).toISOString(), title: a.title, message: a.message, link: a.click || "" }));
      return json({ ok: true, source: "CHIEF", asOf, count: alerts.length, alerts });
    }
    // GET /api/v1/fleet/claims?all=1 → SmartMoving claims (open ones unless all=1), each with its items and the job / crew it came from
    if (b === "claims") {
      const d = await claimsData(); let st = { jobs: [] }; try { ({ state: st } = await loadState()); } catch (e) {}
      const list = (d.sm.claims || []).filter((c) => url.searchParams.get("all") || !/closed/i.test(c.lifecycle));
      const jobs = claimJobs(st, list.map((c) => c.ref), await crewHistory().catch(() => ({})));
      return json({ ok: true, source: "CHIEF", asOf, readAt: d.sm.at ? new Date(d.sm.at).toISOString() : null, count: list.length,
        claims: list.map((c) => ({ ...c, items: (d.details[c.id] || {}).items || [], lastActivity: (d.details[c.id] || {}).lastActivity || "", jobs: jobs[String(c.ref).split("-")[0]] || [] })) });
    }
    // GET /api/v1/fleet/equipment → what's checked out now, recent check in/out and damage reports
    if (b === "equipment") {
      try { const eq = await fetchEquipment(); return json({ ok: true, source: "CHIEF", asOf, checkedOut: eq.checkedOut || [], recent: eq.recent || [], items: (eq.items || []).map(({ photo, ...x }) => ({ ...x, hasPhoto: !!photo })), summary: equipmentLine(eq) }); }
      catch (e) { return json({ error: String(e.message || e) }, 502); }
    }
    // GET /api/v1/fleet/storage → every vault (WHS, WHS B) and FHM POD: who's in it and where it sits, plus empty ones
    if (b === "storage") {
      const map = await storageMap(), out = {};
      for (const [name, w] of Object.entries(map)) {
        const vs = w.vaults || [], pod = vs.some((v) => v.kind === "pod"), empty = (v) => /^\s*empty\s*$/i.test(v.label);
        out[name] = { kind: pod ? "pods" : "warehouse", updated: w.updated, total: vs.length, inUse: vs.filter((v) => !empty(v)).length, empty: vs.filter(empty).length,
          [pod ? "pods" : "vaults"]: vs.map((v) => pod ? { pod: v.spot, customer: empty(v) ? "" : v.label, empty: empty(v), where: podWhere(v), jobNum: v.job || "", job: v.job || "", since: v.since || "", note: v.note || "" }
            : { customer: empty(v) ? "" : v.label, empty: empty(v), row: v.row || "", spot: v.spot || "", level: v.level || "" }) };
      }
      return json({ ok: true, source: "CHIEF", asOf, storage: out });
    }
    const { state } = await loadState();
    // GET /api/v1/fleet/confirmations?date=YYYY-MM-DD → SmartMoving customer confirmations (today + next 3 days when no date)
    if (b === "confirmations") {
      const conf = await custConfData(), dates = d ? [day] : Object.keys(conf.days).filter((x) => x >= dateToLocal(new Date()).slice(0, 10)).sort();
      const days = dates.map((dt) => { const v = conf.days[dt] || { rows: [] };
        const rows = (v.rows || []).map((r) => { const L = conf.log[r.num]; const P = (conf.prefs || {})[(String(r.href || "").match(/[0-9a-f]{8}-[0-9a-f-]{27}/i) || [""])[0]]; return { jobNum: r.num, customer: r.name, type: r.type, confirmed: r.status === "Confirmed", status: r.status, prefers: P && P.pref ? P.pref : null, prefersNote: P ? P.line || "" : "", trucks: +r.trucks || null, movers: +r.movers || null, from: r.loc, followUp: L ? L.how : null, followUpAt: L ? new Date(L.at).toISOString() : null }; });
        return { date: dt, checkedAt: v.at ? new Date(v.at).toISOString() : null, total: rows.length, confirmed: rows.filter((r) => r.confirmed).length, notConfirmed: rows.filter((r) => !r.confirmed).length, jobs: rows }; });
      return json({ ok: true, source: "CHIEF", asOf, days });
    }
    // GET /api/v1/fleet/trips → out-of-town trips (2+ hour drive), from yesterday to 3 weeks ahead, one per SmartMoving job number.
    // id = "T-" + the job number before the dash, so it stays the same from pull to pull (hotels and crew links attach to it).
    if (b === "trips") {
      const doc = await driveData(), today = dateToLocal(new Date()).slice(0, 10);
      const PLAN = (await strongStore().get("ot-plan", { type: "json" })) || {}, FT = (await strongStore().get("fleet-trips", { type: "json" })) || {};
      const HC = (await strongStore().get("ot-hotels-cache", { type: "json" })) || {};
      const PK = ((await strongStore().get("ot-picks", { type: "json" })) || {}).picks || {};
      const CL = (await strongStore().get("crew-locs", { type: "json" })) || {};
      // where the crew is right now: live from the crew lead's phone (check-in link → Share my location), else estimated from SmartMoving status
      const crewNow = (J, P, U) => { const rows = J.filter((j) => j.date === today); if (!rows.length) return null;
        const j = rows.slice().sort((a, b) => (+b.boardAt || 0) - (+a.boardAt || 0))[0], lead = String(j.lead || "").split(" ")[0];
        const live = rows.map((r) => CL[r.id]).filter(Boolean).sort((a, b) => b.t - a.t)[0];
        if (live && Date.now() - live.t < 45 * 60e3) return { lead, mode: "live", lat: live.lat, lng: live.lng, accuracyM: live.acc || null, mph: live.speed, updatedAt: new Date(live.t).toISOString(), trail: (live.trail || []).map((x) => ({ lat: x[0], lng: x[1], at: new Date(x[2]).toISOString() })), status: j.stage || "" };
        const sg = String(j.stage || "Scheduled"), tr = (j.track || []).slice().reverse(), at = (P && P.fromLL && P.fromLL.lat) ? { lat: P.fromLL.lat, lng: P.fromLL.lng } : null, to = (U && U.toLL && U.toLL.lat) ? { lat: U.toLL.lat, lng: U.toLL.lng } : null;
        const base = { lead, mode: "estimated", status: sg };
        if (/unload|done/i.test(sg)) return { ...base, ...(to || {}), where: /done/i.test(sg) ? "done at the delivery" : "unloading at the delivery" };
        if (/in transit/i.test(sg)) { const st = (tr.find((x) => /in transit/i.test(x.s)) || {}).t || Date.now(); return { ...base, where: "driving to the delivery", leftAt: new Date(st).toISOString(), _st: st }; }
        if (/arrived|loading|packing/i.test(sg)) return { ...base, ...(at || {}), where: sg.toLowerCase() + " at the pickup" };
        if (/en route/i.test(sg)) return { ...base, ...(at || {}), where: "on the way to the pickup" };
        return { ...base, ...(at || {}), where: "not started yet" }; };
      const mi = (a, b) => { const R = 3958.8, r = (d) => d * Math.PI / 180, dl = r(b[0] - a[0]), dn = r(b[1] - a[1]); const x = Math.sin(dl / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dn / 2) ** 2; return Math.round(2 * R * Math.asin(Math.sqrt(x)) * 10) / 10; };
      const pt = (ll) => (ll && ll.lat ? { lat: ll.lat, lng: ll.lng } : null);
      const from = new Date(Date.parse(today + "T12:00:00Z") - 864e5).toISOString().slice(0, 10), to = new Date(Date.parse(today + "T12:00:00Z") + 21 * 864e5).toISOString().slice(0, 10);
      const code = (s, k) => (String(s || "").toUpperCase().match(new RegExp("\\b" + k + "\\s*0*(\\d+)", "g")) || []).map((x) => k + " " + x.replace(/\D/g, "").padStart(2, "0"));
      const city = (a, h) => cityState(a, h) || "";
      const groups = {};
      for (const j of currentJobRows(state.jobs || [])) { if (!j || j.gone || !j.date || j.date < from || j.date > to || j.smCancelled || /cancel/i.test(String(j.stage || j.status || ""))) continue;
        const dr = driveForJob(doc, j); if (!dr || dr.mins < OUT_OF_TOWN_MINS) continue;
        const base = String(j.smNum || j.id).split("-")[0]; (groups[base] = groups[base] || []).push({ j, dr }); }
      // a trip's other legs (same job number) that are local still belong to it
      for (const j of currentJobRows(state.jobs || [])) { if (!j || j.gone || !j.date || j.date < from || j.date > to || j.smCancelled) continue; const base = String(j.smNum || "").split("-")[0];
        if (groups[base] && !groups[base].some((x) => x.j.id === j.id)) groups[base].push({ j, dr: driveForJob(doc, j) }); }
      const trips = Object.entries(groups).map(([base, L]) => { L.sort((x, y) => String(x.j.date).localeCompare(String(y.j.date)) || String(x.j.smNum).localeCompare(String(y.j.smNum)));
        const seenJ = new Set(); L = L.filter((x) => { const k = (x.j.smNum || x.j.id) + "|" + x.j.date; if (seenJ.has(k)) return false; seenJ.add(k); return true; }); // one per job number and day
        const J = L.map((x) => x.j), first = J[0], last = J[J.length - 1];
        const start = first.date, end = last.date, done = J.every((j) => j.stage === "Done"), going = start <= today && end >= today && !done;
        const crew = [...new Set(J.flatMap((j) => [j.lead, j.lead2, ...(j.movers || []), ...(j.mv2 || [])].filter(Boolean)))];
        const units = J.flatMap((j) => [j.truck, j.truck2, ...((j.more || []).map((m) => m && m.truck))]);
        const trailers = [...new Set(units.flatMap((u) => code(u, "TRL")))], trucks = [...new Set(units.flatMap((u) => code(u, "TRK")))];
        const days = []; const dset = new Map(J.map((j) => [j.date, j]));
        for (let t = Date.parse(start + "T12:00:00Z"); t <= Date.parse(end + "T12:00:00Z"); t += 864e5) { const dt = new Date(t).toISOString().slice(0, 10), j = dset.get(dt);
          if (!j) { days.push({ date: dt, what: "Drive" }); continue; }
          const ty = String(j.type || ""), what = /unload/i.test(ty) ? "Deliver" : /load only/i.test(ty) ? "Load" : /pack/i.test(ty) ? "Pack" : start !== end ? (dt === start ? "Load" : dt === end ? "Deliver" : "Move") : "Move";
          const c = what === "Deliver" ? city(j.to, j.toCity) : city(j.from, j.fromCity); days.push({ date: dt, what, city: c.replace(/,.*$/, ""), arrive: j.arrive || "", jobNum: j.smNum || "" }); }
        const miles = Math.max(0, ...L.map((x) => (x.dr && x.dr.miles) || 0)) || null;
        const crewNote = (J.map((j) => (String(j.notes || "").match(/Crew note:\s*(.+)$/) || [])[1]).filter(Boolean)[0]) || "";
        // full street addresses from SmartMoving: every stop of every day, and where the crew unloads (the hotel area)
        const stops = J.flatMap((j) => (j.stops || []).map((st) => ({ date: j.date, jobNum: j.smNum || "", kind: st.k, address: st.a, place: st.p || "", lat: st.lat || null, lng: st.lng || null })));
        const unload = J.filter((j) => j.toAddr && j.toAddr !== j.fromAddr).map((j) => ({ j, far: j.fromLL && j.toLL && j.fromLL.lat && j.toLL.lat ? Math.abs(j.fromLL.lat - j.toLL.lat) + Math.abs(j.fromLL.lng - j.toLL.lng) : -1 })).sort((x, y) => y.far - x.far)[0];
        const U = unload && unload.j, P = J.find((j) => j.fromAddr) || null;
        const dest = U && U.toLL && U.toLL.lat ? [U.toLL.lat, U.toLL.lng] : null;
        const hc = dest ? (HC["@" + dest[0].toFixed(2) + "," + dest[1].toFixed(2) + "|50"] || HC["@" + dest[0].toFixed(2) + "," + dest[1].toFixed(2) + "|25"] || HC["@" + dest[0].toFixed(2) + "," + dest[1].toFixed(2)]) : null;
        const nearbyHotels = hc ? (hc.hotels || []).map((h) => ({ name: h.name, brand: h.brand || "", kind: h.kind, address: h.address || "", phone: h.phone || "", website: h.web || "", lat: h.lat, lng: h.lon, miles: mi(dest, [h.lat, h.lon]) }))
          .filter((h) => h.miles <= 25.5).sort((a, b) => a.miles - b.miles).slice(0, 80) : [];
        return { id: "T-" + base, jobNums: [...new Set(J.map((j) => j.smNum).filter(Boolean))], customer: first.customer || "",
          from: city(first.from, first.fromCity), to: city(last.to, last.toCity), miles, driveMins: Math.max(0, ...L.map((x) => (x.dr && x.dr.mins) || 0)) || null,
          start, end, status: done ? "Done" : going ? "In progress" : end < today ? "Past" : "Upcoming",
          pickupAddress: (P && P.fromAddr) || "", deliveryAddress: (U && U.toAddr) || "", pickupPoint: pt(P && P.fromLL), deliveryPoint: pt(U && U.toLL), stops,
          crewNow: crewNow(J, P, U),
          nearbyHotels, nearbyHotelsNote: dest ? (hc ? "hotels and motels within 25 miles of the delivery address, closest first (OpenStreetMap)" : "not looked up yet") : "no delivery address yet",
          lead: first.lead || "", crew, trucks, trailers, days, hotel: (FT[base] && FT[base].hotel) || (PK[base] ? { ...PK[base], source: "CHIEF" } : null), ...(FT[base] && Array.isArray(FT[base].hotels) && FT[base].hotels.length > 1 ? { hotels: FT[base].hotels } : {}),
          // CHIEF's plan-ahead checklist for each day of the trip (Out-of-Town Jobs page)
          checklist: J.map((j) => { const p = PLAN["ot:" + (j.smNum || j.id) + ":" + j.date] || {}; return { date: j.date, jobNum: j.smNum || "", fuelCard: !!p.fuel, kit: !!p.kit, crewTold: !!p.crew, customerConfirmed: !!p.cust, hotelBooked: !!p.hotel, note: p.note || "" }; }),
          notes: [crewNote, ...J.map((j) => (PLAN["ot:" + (j.smNum || j.id) + ":" + j.date] || {}).note).filter(Boolean)].filter(Boolean).join(" · ") }; })
        .filter((t) => t.status !== "Past").sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
      // the real driving route for each trip (highways and streets, from OpenStreetMap routing), kept 14 days
      const rs = strongStore(), RT = (await rs.get("ot-routes", { type: "json" })) || {}; let fresh = 0, changed = false;
      const along = (pts, f) => { const d = [0]; for (let i = 1; i < pts.length; i++) d.push(d[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], (pts[i][1] - pts[i - 1][1]) * Math.cos(pts[i][0] * Math.PI / 180)));
        const g = d[d.length - 1] * Math.max(0, Math.min(1, f)); const i = d.findIndex((x) => x >= g); if (i <= 0) return pts[0]; const q = (g - d[i - 1]) / ((d[i] - d[i - 1]) || 1); return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * q, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * q]; };
      for (const t of trips) { const a = t.pickupPoint, b = t.deliveryPoint; if (!a || !b) continue;
        const k = [a.lat, a.lng, b.lat, b.lng].map((x) => (+x).toFixed(3)).join(","); let r = RT[k];
        if ((!r || Date.now() - r.at > 14 * 864e5) && fresh < 4) { fresh++;
          try { const d = await fetch(`https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(9000), headers: { "user-agent": "CHIEF dispatch (Firehouse Movers)" } }).then((x) => x.json());
            const R = d && d.routes && d.routes[0]; if (R) { let pts = R.geometry.coordinates.map(([x, y]) => [+y.toFixed(5), +x.toFixed(5)]); if (pts.length > 400) { const n = Math.ceil(pts.length / 400); pts = pts.filter((p, i) => i % n === 0 || i === pts.length - 1); }
              r = RT[k] = { pts, mi: Math.round(R.distance / 1609.34), min: Math.round(R.duration / 60), at: Date.now() }; changed = true; } } catch (e) {} }
        if (r) t.route = { miles: r.mi, minutes: r.min, points: r.pts.map(([lat, lng]) => ({ lat, lng })), source: "OpenStreetMap (OSRM)" };
        const c = t.crewNow; if (c && c._st) { const mins = (r && r.min) || t.driveMins || 240, f = (Date.now() - c._st) / (mins * 60e3);
          c.progress = Math.min(0.97, Math.max(0, Math.round(f * 100) / 100)); c.eta = new Date(c._st + mins * 60e3).toISOString();
          if (r) { const p = along(r.pts, c.progress); c.lat = p[0]; c.lng = p[1]; } delete c._st; } }
      if (changed) { try { await rs.setJSON("ot-routes", RT); } catch (e) {} }
      // the same map CHIEF shows (Street or Satellite), free Esri tiles that work in Leaflet with no key
      const map = { street: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
        satellite: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        satelliteLabels: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}"],
        attribution: "Esri, Maxar", hotelRadiusMiles: 25, howCHIEFShowsIt: "No routes until a trip is tapped; then only that trip's route (route.points), pickup, delivery, its hotels and its crew (crewNow)." };
      return json({ ok: true, source: "CHIEF", asOf, count: trips.length, map, trips });
    }
    // GET /api/v1/fleet/checkins?date=YYYY-MM-DD → crew check-ins (on track, going over, needs a truck, needs help, done by)
    if (b === "checkins") {
      const jobs = (state.jobs || []).filter((j) => j.date === day && (j.checkins || []).length).map((j) => ({ id: j.id, smNum: j.smNum || "", customer: j.customer || "", truck: j.truck || "", lead: j.lead || "", status: j.stage || "", checkins: checkinsOf(j), latest: checkinsOf(j).slice(-1)[0] || null }));
      return json({ ok: true, source: "CHIEF", asOf, date: day, count: jobs.length, jobs });
    }
    const feed = fleetFeed(state, day);
    // every job also carries its customer confirmation, its vaults / PODs and its latest crew check-in
    const [smap, conf] = await Promise.all([storageMap().catch(() => ({})), custConfData().catch(() => ({ days: {}, log: {} }))]);
    const byId = new Map(currentJobRows(state.jobs || []).map((j) => [j.id, j]));
    const extra = (fj) => { const j = byId.get(fj.id) || { ...fj, date: day }; const ck = checkinsOf(j);
      return { confirmation: confForJob(conf, { ...j, date: j.date || day }), storage: storageForJob(smap, j), checkin: ck.slice(-1)[0] || null }; };
    feed.crews.forEach((c) => c.jobs.forEach((jb) => Object.assign(jb, extra(jb))));
    if (b === "crews") return json({ ...feed, crews: feed.crews.map(({ jobs, ...c }) => ({ ...c, jobs: jobs.length })) });
    if (b === "jobs") {
      // one entry per job: a 2- or 3-truck job comes once, with every truck, lead and crew in truckList
      const { crews, ...head } = feed, byId = new Map();
      crews.forEach((c) => c.jobs.forEach((j) => {
        const t = { trailer: c.trailer, truck: c.truck, lead: c.lead, members: c.members, crewTime: c.crewTime, part: j.part };
        const had = byId.get(j.id);
        if (!had) byId.set(j.id, { ...j, lead: c.lead, members: c.members, truck: c.truck, trailer: c.trailer, crewTime: c.crewTime, truckList: [t] });
        else { had.truckList.push(t); had.truckList.sort((x, y) => (x.part || 9) - (y.part || 9)); const f = had.truckList[0]; Object.assign(had, { lead: f.lead, members: f.members, truck: f.truck, trailer: f.trailer, crewTime: f.crewTime }); }
      }));
      const jobs = [...byId.values()].map((j) => ({ ...j, trucks: Math.max(j.trucks || 1, j.truckList.length), multiTruck: Math.max(j.trucks || 1, j.truckList.length) > 1, allMembers: [...new Set(j.truckList.flatMap((t) => t.members || []))] }));
      return json({ ...head, jobCount: jobs.length, jobs });
    }
    if (b && b !== "status") return json({ error: "use /api/v1/fleet, /api/v1/fleet/crews, /api/v1/fleet/jobs, /api/v1/fleet/changes, /api/v1/fleet/confirmations, /api/v1/fleet/storage, /api/v1/fleet/checkins, /api/v1/fleet/trips, /api/v1/fleet/equipment, /api/v1/fleet/claims, /api/v1/fleet/alerts or /api/v1/fleet/ipads" }, 404);
    return json(feed);
  }

  if (!process.env.CHIEF_API_KEY) return json({ error: "API is off: set CHIEF_API_KEY in Netlify, then redeploy." }, 503);
  if (!isApiClient(req)) return json({ error: "missing or wrong API key" }, 401);

  try {
    // GET /api/v1 or /api/v1/state → everything
    if (!a || a === "state") {
      if (req.method !== "GET") return json({ error: "use GET" }, 405);
      const { state } = await loadState();
      const { chat, tombstones, ...rest } = state;
      return json(rest);
    }

    // GET /api/v1/briefing → plain-text summary of today (for Siri Shortcuts, Alexa, texts)
    if (a === "briefing") {
      const { state } = await loadState();
      let text = briefingText(state);
      try { if (process.env.EQUIPMENT_STATUS_URL) text += " " + equipmentLine(await fetchEquipment()); } catch (e) {}
      return url.searchParams.get("format") === "json" ? json({ text }) : new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", ...CORS } });
    }

    // GET /api/v1/today → today's events, reminders and open duties as JSON
    if (a === "today") {
      const { state } = await loadState();
      const day = dateToLocal(new Date()).slice(0, 10);
      return json({
        date: day,
        events: state.events.filter((e) => (e.start || "").startsWith(day)).sort((x, y) => x.start.localeCompare(y.start)),
        reminders: state.reminders.filter((r) => !r.done && (r.due || "").slice(0, 10) <= day),
        duties: state.duties.map((d) => ({ ...d, doneToday: d.lastDone === day })),
        emailsToSend: state.emails.filter((e) => e.status !== "sent"),
      });
    }

    // GET /api/v1/equipment → live equipment status (from the Firehouse equipment app)
    if (a === "equipment") {
      try { return json(await fetchEquipment()); }
      catch (e) { return json({ error: String(e.message || e) }, e.code === "not_configured" ? 503 : 502); }
    }

    // POST /api/v1/smartmoving  → SmartMoving webhook / Zapier / Make. One job or {jobs:[...]}.
    if (a === "smartmoving") {
      if (req.method === "GET" && b === "last") return json((await getJSON("lastWebhook", null)) || { note: "nothing received yet" });
      if (req.method !== "POST") return json({ error: "use POST" }, 405);
      const payload = await req.json().catch(() => null);
      if (!payload) return json({ error: "send JSON" }, 400);
      await setJSON("lastWebhook", { receivedAt: new Date().toISOString(), payload });
      const list = Array.isArray(payload) ? payload : Array.isArray(payload.jobs) ? payload.jobs : [payload];
      const { result } = await updateState((state) => importJobs(state, list));
      return json(result, result.added || result.updated ? 200 : 422);
    }

    // Collections: events | reminders | notes | crew | emails | duties | docs
    if (!COLS.includes(a)) return json({ error: `unknown path. Try: ${COLS.join(", ")}, today, briefing, equipment, smartmoving` }, 404);

    if (req.method === "GET") {
      const { state } = await loadState();
      if (b) { const it = state[a].find((x) => x.id === b); return it ? json(it) : json({ error: "not found" }, 404); }
      let items = state[a];
      const since = url.searchParams.get("since"); // e.g. ?since=2026-11-14 filters events/reminders by date
      if (since && (a === "events" || a === "reminders")) items = items.filter((x) => (x.start || x.due || "") >= since);
      return json(items);
    }

    if (req.method === "POST" && !b) {
      const body = await req.json().catch(() => null);
      if (!body) return json({ error: "send JSON" }, 400);
      const list = Array.isArray(body) ? body : [body];
      if (list.length > 200) return json({ error: "max 200 items per request" }, 400);
      const built = list.map((x) => buildItem(a, { source: "api", ...x }));
      const bad = built.findIndex((x) => x.error);
      if (bad >= 0) return json({ error: built[bad].error, index: bad }, 400);
      const items = built.map((x) => x.item);
      if (a !== "events") items.forEach((x) => delete x.source);
      await updateState((state) => { state[a].push(...items); });
      return json(Array.isArray(body) ? items : items[0], 201);
    }

    if ((req.method === "PATCH" || req.method === "PUT") && b) {
      const body = await req.json().catch(() => null);
      if (!body) return json({ error: "send JSON" }, 400);
      const { result } = await updateState((state) => {
        const i = state[a].findIndex((x) => x.id === b);
        if (i < 0) return { error: "not found", status: 404 };
        const merged = req.method === "PATCH" ? body : { ...body };
        const r = buildItem(a, merged, req.method === "PATCH" ? state[a][i] : { id: b });
        if (r.error) return { error: r.error, status: 400 };
        state[a][i] = r.item;
        return { item: r.item };
      });
      return result.error ? json({ error: result.error }, result.status) : json(result.item);
    }

    if (req.method === "DELETE" && b) {
      const { result } = await updateState((state) => {
        const n = state[a].length;
        state[a] = state[a].filter((x) => x.id !== b);
        if (state[a].length === n) return { found: false };
        state.tombstones[b] = Date.now();
        return { found: true };
      });
      return result.found ? json({ deleted: b }) : json({ error: "not found" }, 404);
    }

    return json({ error: "method not allowed" }, 405);
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
};

// Adds or updates SmartMoving jobs, plus a crew-call reminder (moves) and a confirmation draft (has email).
function importJobs(state, list) {
  const team = state.settings.team;
  const out = { added: 0, updated: 0, skipped: 0, reminders: 0, emails: 0, ids: [] };
  const nowLocal = dateToLocal(new Date());
  for (const raw of list.slice(0, 200)) {
    const j = jobFromPayload(raw);
    if (!j.start) { out.skipped++; continue; }
    const smKey = j.jobId ? `sm:${j.jobId}` : `${(j.customer || j.title).toLowerCase()}|${j.start}|${j.type.toLowerCase()}`;
    const type = j.type || classifyJob(j.title);
    const fields = {
      title: j.title, start: j.start, location: j.location, kind: type, owner: j.crewLead || ownerFor(type, team),
      customer: j.customer, phone: j.phone, email: j.email, notes: [j.jobId ? `SmartMoving #${j.jobId}` : "", j.notes].filter(Boolean).join(" · "),
      source: "SmartMoving", smKey, updatedAt: Date.now(),
    };
    const existing = state.events.find((e) => e.smKey === smKey);
    if (existing) {
      if (existing.start !== fields.start) existing.alerted = false;
      // Only overwrite what this update actually contains, so a partial webhook doesn't erase a phone or email.
      for (const [k, v] of Object.entries(fields)) if (v !== "" && v != null) existing[k] = v;
      if (!j.customer) existing.title = existing.title || fields.title;
      out.updated++; out.ids.push(existing.id); continue;
    }
    const ev = { id: uid(), alerted: false, ...fields };
    state.events.push(ev); out.added++; out.ids.push(ev.id);
    if (type === "Move" && j.start > nowLocal) {
      const d = localToDate(j.start); const before = new Date(d.getTime() - 864e5);
      const due = dateToLocal(before).slice(0, 10) + "T16:00";
      if (due > nowLocal) {
        state.reminders.push({ id: uid(), text: `Call the crew about ${j.customer || "the"} move on ${d.toLocaleDateString("en-US", { timeZone: process.env.CHIEF_TIMEZONE || "America/Chicago", weekday: "short", month: "short", day: "numeric" })}`, due, crewName: "crew", repeat: "", done: false, fired: false, updatedAt: Date.now() });
        out.reminders++;
      }
    }
    if (ev.email && j.start > nowLocal) {
      const m = confirmationEmail(ev, state.settings.business);
      state.emails.push({ id: uid(), ...m, status: "draft", alerted: false, updatedAt: Date.now() });
      out.emails++;
    }
  }
  return out;
}

export const config = { path: ["/api/v1", "/api/v1/*"] };
