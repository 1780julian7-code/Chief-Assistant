// Claims: SmartMoving's Customer Service → Claims list (read by the extension every 15 minutes) with each open claim's
// items, the job and crew each claim came from (from CHIEF's jobs), and claims from Peter's Fleet App.
//   GET  /api/claims                 → { sm:{at, claims:[...]}, details:{claimId:{...}}, jobs:{ref:[...]}, fleet:[...] }
//   PUT  /api/claims {claims:[...]}  → saves SmartMoving's list; new claims → phone alert + Fleet App push
//   POST /api/claims {detail:{id,…}} → saves one claim's items
import { json, CORS, isAppUser, isApiClient, loadState, notify, fleetPush, inBackground, claimsData, claimJobs, crewHistory } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";
const st = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
const s = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);
  // a crew photo from a Fleet App damage report, passed through so CHIEF can attach it to the claims email.
  // Only photos that belong to a claim CHIEF already has (claim id + photo number), never any other address.
  const u = new URL(req.url);
  if (req.method === "GET" && u.pathname === "/api/claims/photo") {
    const d = await claimsData(); const c = (d.fleet || []).find((x) => String(x.id) === u.searchParams.get("claim"));
    const src = c && [].concat(c.photos || [])[+u.searchParams.get("n") || 0];
    if (!src || !/^https:\/\//.test(src)) return json({ error: "no such photo" }, 404);
    const r = await fetch(src).catch(() => null);
    if (!r || !r.ok) return json({ error: "the Fleet App didn't send the photo" }, 502);
    return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") || "image/jpeg", "cache-control": "private, max-age=600" } });
  }
  if (req.method === "GET") {
    const d = await claimsData();
    let state = { jobs: [] }; try { ({ state } = await loadState()); } catch (e) {}
    // the crew you set by hand on a claim (Claims page or a crew profile), so the Claims page shows it
    const crewEdits = {}; try { const P = (await st().get("progress", { type: "json" })) || {};
      for (const [k, l] of Object.entries(P.links || {})) if (l && l.manual && (k.startsWith("sm:") || k.startsWith("fl:"))) crewEdits[k] = { people: l.people || [], lead: l.lead || "" }; } catch (e) {}
    return json({ ...d, crewEdits, jobs: claimJobs(state, [...(d.sm.claims || []).map((c) => c.ref), ...(d.fleet || []).map((c) => c.jobNum || c.job || "")], await crewHistory().catch(() => ({}))) });
  }
  const b = await req.json().catch(() => ({}));
  const store = st();
  if (req.method === "PUT" && Array.isArray(b.claims)) {
    const claims = b.claims.slice(0, 300).map((c) => ({ num: s(c.num, 30), id: /^[0-9a-f-]{36}$/i.test(c.id || "") ? c.id : "", lifecycle: s(c.lifecycle, 30), status: s(c.status, 80), type: s(c.type, 60),
      claimant: s(c.claimant, 80), assigned: s(c.assigned, 60), ref: s(c.ref, 20), opp: /^[0-9a-f-]{36}$/i.test(c.opp || "") ? c.opp : "", received: s(c.received, 20), daysOpen: s(c.daysOpen, 6), ack: !!c.ack, due: s(c.due, 20) })).filter((c) => c.num);
    const prev = (await store.get("claims-sm", { type: "json" })) || null;
    await store.setJSON("claims-sm", { at: Date.now(), claims });
    if (prev && Array.isArray(prev.claims)) {
      const was = new Map(prev.claims.map((c) => [c.num, c]));
      const fresh = claims.filter((c) => !was.has(c.num));
      const moved = claims.filter((c) => was.has(c.num) && (was.get(c.num).status !== c.status || was.get(c.num).lifecycle !== c.lifecycle));
      if (fresh.length) {
        let state = { jobs: [] }; try { ({ state } = await loadState()); } catch (e) {}
        const jobs = claimJobs(state, fresh.map((c) => c.ref), await crewHistory().catch(() => ({})));
        // who did the job: every lead and mover on it, tied to their Crew Progress file right away
        const crewOf = (c) => { const js = jobs[String(c.ref || "").split("-")[0]] || []; const leads = [...new Set(js.flatMap((j) => [j.lead, j.lead2, ...(j.more || []).map((m) => m.lead)]).filter(Boolean))];
          const movers = [...new Set(js.flatMap((j) => j.movers || []).filter((m) => m && !leads.includes(m)))]; return { js, leads, movers }; };
        try { const pst = st(); const P = (await pst.get("progress", { type: "json" })) || { people: {}, links: {} }; P.links = P.links || {};
          for (const c of fresh) { const { leads, movers } = crewOf(c); if ((leads.length || movers.length) && !P.links["sm:" + c.num]) P.links["sm:" + c.num] = { people: [...leads, ...movers], lead: leads[0] || "", at: Date.now(), auto: true }; }
          await pst.setJSON("progress", P); } catch (e) {}
        const line = (c) => { const { js, leads, movers } = crewOf(c), j = js[0];
          return `${c.claimant} · #${c.ref}${j ? ` · ${j.date} · ${[j.truck, j.truck2].filter(Boolean).join(" & ")}` : ""} · ${c.status}\n${leads.length || movers.length ? `Crew: ${leads.map((x) => x + " (lead)").concat(movers).join(", ")} · added to Crew Progress` : "Crew not known yet: pick who did it in Crew Progress"}`; };
        const site = process.env.URL || "";
        await notify({ kind: "claim", title: fresh.length === 1 ? `🧾 New claim: ${fresh[0].claimant}` : `🧾 ${fresh.length} new claims`, message: fresh.map(line).join("\n") + "\n\n📦 The claim packet (job, crew, their reviews and GroupMe photos from the move) is ready on the Claims page.", click: site ? site + (fresh.length === 1 ? "/#claims?packet=" + encodeURIComponent(fresh[0].id || fresh[0].num) : "/#claims") : "", clickLabel: fresh.length === 1 ? "Open the claim packet" : "Open Claims" }).catch(() => {});
      }
      if (fresh.length || moved.length) await inBackground(context, () => fleetPush("claims.changed", { added: fresh, changed: moved }));
    }
    return json({ ok: true, count: claims.length });
  }
  if (req.method === "POST" && b.detail && b.detail.id) {
    const d = b.detail; if (!/^[0-9a-f-]{36}$/i.test(d.id)) return json({ error: "bad id" }, 400);
    // one key per claim, so several claims saved at once can't overwrite each other
    await store.setJSON("claims-detail/" + d.id, { status: s(d.status, 80), opportunity: s(d.opportunity, 30), lastActivity: s(d.lastActivity, 30), t: Date.now(),
      items: (Array.isArray(d.items) ? d.items : []).slice(0, 40).map((i) => ({ commodity: s(i.commodity, 60), item: s(i.item, 120), qty: s(i.qty, 10), damage: s(i.damage, 200), amount: s(i.amount, 20), crew: s(i.crew, 80), settlement: s(i.settlement, 40), settled: s(i.settled, 20) })) });
    return json({ ok: true });
  }
  return json({ error: "nothing to do" }, 400);
};
export const config = { path: ["/api/claims", "/api/claims/photo"] };
