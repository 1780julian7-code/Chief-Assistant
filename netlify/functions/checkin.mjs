// Crew check-ins: CHIEF texts the crew lead a link; the lead answers how the job is going, no sign-in needed.
//   GET  /api/checkin-link?j=<job id>   (signed in to CHIEF) → { url } the link to text the lead
//   GET  /api/checkin?j=<id>&k=<key>    → the job, for the check-in page
//   POST /api/checkin {j,k,status,...}  → saves the answer on the job and alerts your phone
import { createHmac, timingSafeEqual } from "node:crypto";
import { json, CORS, isAppUser, loadState, updateState, notify, inBackground, strongStore } from "../lib/core.mjs";

const secret = () => process.env.CHIEF_API_KEY || process.env.CHIEF_PASSWORD || "";
const keyFor = (id) => createHmac("sha256", secret()).update("checkin|" + id).digest("hex").slice(0, 24);
const okKey = (id, k) => { const a = Buffer.from(keyFor(id)), b = Buffer.from(String(k || "")); return a.length === b.length && timingSafeEqual(a, b); };
const s = (v, n = 300) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const first = (x) => String(x || "").trim().split(/\s+/)[0] || "";
const trucksOf = (j) => [[j.truck, j.lead], [j.truck2, j.lead2], ...(Array.isArray(j.more) ? j.more.map((m) => [m && m.truck, m && m.lead]) : [])].filter(([t, l]) => t || l).map(([t, l]) => ({ truck: t || "", lead: l || "" }));
// a crew member's short name: no "*" (Firehouse) or LLC company prefix (A&H, AMG, JNM, STJ), just the first name
const shortName = (x) => String(x || "").replace(/^\*/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").trim().split(/\s+/)[0] || "";
const crewNames = (j) => [...new Set([...trucksOf(j).map((t) => t.lead), ...(Array.isArray(j.movers) ? j.movers : [])].map(shortName).filter(Boolean))].slice(0, 12);
const lastSent = (j) => { const a = Array.isArray(j.ckSent) ? j.ckSent : []; return a.length ? a[a.length - 1] : null; };
const ago = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? m + " min" : Math.floor(m / 60) + " hr " + (m % 60) + " min"; };
const LABEL = { ontrack: "✅ On track, within the estimate", over: "⚠️ Going over the estimate", truck: "🚚 Needs another truck", help: "🆘 Needs help" };

export default async (req, context) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url), path = url.pathname.replace(/\/+$/, "");
  if (!secret()) return json({ error: "Set CHIEF_API_KEY in Netlify." }, 503);

  // you're on the computer: push the text to your phone; tapping the alert opens Messages with it ready
  if (path === "/api/text-to-phone") {
    if (!isAppUser(req)) return json({ error: "wrong password" }, 401);
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const b = await req.json().catch(() => ({}));
    const nums = (Array.isArray(b.numbers) ? b.numbers : []).map((x) => String(x).replace(/[^\d+]/g, "")).filter((x) => x.length >= 10).slice(0, 10);
    const text = s(b.text, 900); if (!text) return json({ error: "no message" }, 400);
    if (!process.env.NTFY_TOPIC) return json({ error: "Phone alerts aren't set up (NTFY_TOPIC)." }, 503);
    const origin = process.env.URL || url.origin;
    const link = `${origin}/sms.html#n=${encodeURIComponent(nums.join(","))}&b=${encodeURIComponent(text)}`;
    await notify({ title: "Tap to text " + (s(b.to, 60) || "the crew"), message: text.slice(0, 300), click: link, clickLabel: "Open Messages" });
    return json({ ok: true });
  }
  if (path === "/api/checkin-link") {
    if (!isAppUser(req)) return json({ error: "wrong password" }, 401);
    const id = s(url.searchParams.get("j"), 40);
    const origin = process.env.URL || url.origin;
    return json({ url: `${origin}/checkin.html?j=${encodeURIComponent(id)}&k=${keyFor(id)}` });
  }

  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const id = s(body.j || url.searchParams.get("j"), 40), k = body.k || url.searchParams.get("k");
  if (!id || !okKey(id, k)) return json({ error: "This check-in link isn't valid. Ask dispatch for a new one." }, 403);

  if (req.method === "GET") {
    const { state } = await loadState();
    const j = (state.jobs || []).find((x) => x.id === id);
    if (!j) return json({ error: "This job is no longer in CHIEF." }, 404);
    // only what the crew needs: no customer phone, email or full name
    const cust = String(j.customer || "").trim().split(/\s+/);
    return json({ job: { smNum: j.smNum || "", customer: cust[0] ? cust[0] + (cust[1] ? " " + cust[1][0] + "." : "") : "", date: j.date || "", arrive: j.arrive || j.time || "", hours: j.hours || "", type: j.type || "", trucks: trucksOf(j).map((t) => ({ truck: t.truck, lead: shortName(t.lead) })), crew: crewNames(j), status: j.stage || "", last: (j.checkins || []).slice(-1)[0] || null } });
  }

  // the crew lead tapped "Share my location": the phone sends where the truck is every couple of minutes while the page is open.
  // Kept apart from the jobs (its own store), latest spot plus a short trail, for the Out-of-Town map.
  if (req.method === "POST" && body.loc) {
    const lat = +body.loc.lat, lng = +body.loc.lng, acc = Math.round(+body.loc.acc || 0);
    if (!(lat > -90 && lat < 90 && lng > -180 && lng < 180)) return json({ error: "bad location" }, 400);
    const st = strongStore(), L = (await st.get("crew-locs", { type: "json" })) || {}, now = Date.now();
    for (const k of Object.keys(L)) if (now - (L[k].t || 0) > 2 * 864e5) delete L[k];
    const o = L[id] || { trail: [] }; o.lat = lat; o.lng = lng; o.acc = acc; o.t = now; o.who = s(body.who, 40) || o.who || "";
    o.speed = body.loc.speed != null ? Math.round(+body.loc.speed * 2.237) : null; // m/s → mph
    o.trail = [...(o.trail || []), [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5, now]].slice(-120); L[id] = o;
    await st.setJSON("crew-locs", L); return json({ ok: true, t: now });
  }
  // the crew opened the link: that proves the text got to them. Tell dispatch once per text sent.
  if (req.method === "POST" && body.open) {
    let who = s(body.who, 40); let info = null;
    await updateState((state) => {
      const j = (state.jobs || []).find((x) => x.id === id); if (!j) return;
      if (!who) who = shortName((trucksOf(j)[0] || {}).lead); // no name on the link: it went to the crew lead
      const sent = lastSent(j), since = sent ? sent.t : Date.now() - 3 * 3600e3;
      const already = (j.ckOpens || []).some((o) => o.t >= since);
      (j.ckOpens = j.ckOpens || []).push({ t: Date.now(), who });
      if (!already) (j.log = j.log || []).push({ t: Date.now(), m: "📬 Check-in text opened" + (who ? " (" + who + ")" : "") }); j.ckOpens = j.ckOpens.slice(-30); j.updatedAt = Date.now(); j.edited = Date.now();
      if (!already) info = { j: { ...j }, sent };
    });
    if (info) {
      const j = info.j, crew = trucksOf(j).map((t) => [t.truck, shortName(t.lead)].filter(Boolean).join(" ")).join(" & ");
      const after = info.sent ? " · " + ago(Date.now() - info.sent.t) + " after you texted" : "";
      try { await inBackground(context, () => notify({ title: "📬 Check-in text received: " + (j.customer || "#" + j.smNum), message: `${who ? who + " opened the link" : "The crew opened the link"}${crew ? " (" + crew + ")" : ""}${after}` })); } catch (e) {}
    }
    return json({ ok: true });
  }

  if (req.method === "POST") {
    const status = ["ontrack", "over", "truck", "help"].includes(body.status) ? body.status : "ontrack";
    const c = { t: Date.now(), status, overBy: s(body.overBy, 40), doneBy: s(body.doneBy, 20), need: s(body.need, 300), note: s(body.note, 400), who: s(body.who, 60), extraTruck: !!body.extraTruck, help: !!body.help };
    if (/^\s*(no|none|nope|n\/?a|nothing|-+)\s*\.?$/i.test(c.need)) c.need = ""; // "No" means they don't need anything
    if (status === "truck") c.extraTruck = true; if (status === "help") c.help = true;
    let job = null;
    await updateState((state) => {
      const j = (state.jobs || []).find((x) => x.id === id); if (!j) return;
      if (!c.who) c.who = shortName((trucksOf(j)[0] || {}).lead); // no name on the link: it went to the crew lead
      const sent = lastSent(j); if (sent && c.t >= sent.t) c.replyMins = Math.round((c.t - sent.t) / 60000);
      (j.checkins = j.checkins || []).push(c); j.checkins = j.checkins.slice(-20);
      const line = [LABEL[status], c.overBy && "over by " + c.overBy, c.extraTruck && status !== "truck" && "needs another truck", c.help && status !== "help" && "needs help", c.doneBy && "done by " + c.doneBy, c.need && "needs: " + c.need, c.note].filter(Boolean).join(" · ");
      (j.log = j.log || []).push({ t: c.t, m: "Crew check-in" + (c.who ? " (" + c.who + ")" : "") + ": " + line });
      j.updatedAt = Date.now(); j.edited = Date.now(); job = { ...j, line };
    });
    if (!job) return json({ error: "This job is no longer in CHIEF." }, 404);
    const urgent = status !== "ontrack" || c.extraTruck || c.help || !!c.need;
    const crew = trucksOf(job).map((t) => [t.truck, first(t.lead)].filter(Boolean).join(" ")).join(" & ");
    const by = c.who ? `${c.who} answered${c.replyMins != null ? " in " + ago(c.replyMins * 60000) : ""}\n` : "";
    try { await inBackground(context, () => notify({ title: (urgent ? "⚠ " : "") + "Check-in: " + (job.customer || "#" + job.smNum), message: `${by}${crew ? crew + "\n" : ""}${job.line}` })); } catch (e) {}
    return json({ ok: true });
  }
  return json({ error: "method not allowed" }, 405);
};

export const config = { path: ["/api/checkin", "/api/checkin-link", "/api/text-to-phone"] };
