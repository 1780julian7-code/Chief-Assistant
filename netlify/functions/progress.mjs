// Crew Progress: each employee's path to crew lead — stage, skills checklist, notes, jobs worked (from the Fleet App's
// daily crews) and the claims tied to them (every claim is tied to the crew that did the job, as soon as it comes in).
//   GET  /api/progress            → { store:{people, links}, days:{date:[{lead,members,llc}]}, claims:[...], roster }
//   POST /api/progress {person, stage?, checks?, note?, removeNote?}   → update one person's file
//   POST /api/progress {person, gift:{date,amount,card,reason,reviews}} | {person, removeGift} | {person, giftPhoto:{gift,data}} | {person, removePhoto:{gift,photo}}
//   GET  /api/progress/photo?id=  → { data } (a gift-card photo)
//   POST /api/progress {claim, people:[names], lead}                    → tie a claim to who did it (or fix it)
import { json, CORS, isAppUser, loadState, strongStore, fetchFleet, claimsData, claimJobs, crewHistory, dateToLocal, unitCodes } from "../lib/core.mjs";
const s = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const STAGES = ["Mover", "Experienced mover", "Driver", "Lead in training", "Crew lead"];

// Fleet App crews for past days, saved here so job counts keep growing (fills in up to 12 missing days per visit, 120 days back)
async function crewDays() {
  const st = strongStore(), days = (await st.get("progress-days", { type: "json" })) || {};
  const today = dateToLocal(new Date()).slice(0, 10); let added = 0, ch = false;
  for (let i = 1; i <= 120 && added < 12; i++) {
    const d = dateToLocal(new Date(Date.now() - i * 864e5)).slice(0, 10);
    if (days[d]) continue;
    try { const r = await fetchFleet("status", { date: d }, { maxAgeMs: 0 }); days[d] = (r.crews || []).map((c) => ({ lead: c.lead || "", members: c.members || [], llc: !!c.llc })); added++; ch = true; } catch (e) { break; }
  }
  const cut = dateToLocal(new Date(Date.now() - 5 * 365 * 864e5)).slice(0, 10);
  for (const k of Object.keys(days)) if (k < cut) { delete days[k]; ch = true; }
  if (ch) await st.setJSON("progress-days", days);
  return { days, today };
}

const QUALS = ["trainer", "lead", "verified", "warehouse", "driver"];
const LOGS = { writeup: "writeups", review: "perfReviews", training: "trainings", attendance: "attendance" };
export const DEF_W = { inspections: 20, claims: 20, attendance: 20, reviews: 20, training: 10, writeups: 10 };
const nk = (x) => { const w = String(x || "").replace(/^[\s*]+/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").replace(/\(.*?\)/g, " ").trim().toLowerCase().split(/\s+/).filter(Boolean); return w.length ? w[0] + (w[1] ? " " + w[1][0] : "") : ""; };
// Who was on the schedule (CHIEF's SmartMoving crews) but doesn't show as working (Fleet App crews + inspections) that day.
export async function attendanceCheck(date) {
  const st = strongStore(); let state = { jobs: [] }; try { ({ state } = await loadState()); } catch (e) {}
  const words = (x) => String(x || "").replace(/^[\s*]+/, "").replace(/^(A&H|AMG|JNM|STJ)\s+/i, "").replace(/\(.*?\)/g, " ").replace(/\./g, "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  // "Noe" = "Jose Noe Martinez", "Joseph H" = "Joseph Hawkins": the first word is one of theirs, and a last initial matches a later word
  const sameP = (a, b) => { const A = words(a), B = words(b); if (!A.length || !B.length) return false; const [s1, ...rest] = A.length <= B.length ? [A[0], ...A.slice(1)] : [B[0], ...B.slice(1)], other = A.length <= B.length ? B : A;
    if (!other.includes(s1)) return false; return rest.every((w) => w.length === 1 ? other.some((o) => o !== s1 && o[0] === w) : other.includes(w)); };
  const sched = [];
  for (const j of state.jobs || []) { if (j.date !== date || j.gone || j.smCancelled) continue;
    const units = unitCodes([j.truck, j.truck2, ...(Array.isArray(j.more) ? j.more.map((m) => m && m.truck) : [])].join(" "));
    const ppl = [j.lead, j.lead2, ...(j.movers || []), ...(Array.isArray(j.more) ? j.more.flatMap((m) => [m && m.lead, ...((m && m.movers) || [])]) : [])].filter(Boolean);
    for (const n of ppl) { const name = String(n).replace(/^[\s*]+/, "").trim(); if (!name || /extra mover|tbd|helper|^\d+\s*-/i.test(name)) continue;
      const had = sched.find((x) => sameP(x.name, name)); if (had) { units.forEach((u) => had.units.includes(u) || had.units.push(u)); continue; }
      sched.push({ name, job: (j.customer || "") + (j.smNum ? " #" + j.smNum : ""), truck: [j.truck, j.truck2].filter(Boolean).join(" & "), units: units.slice() }); } }
  const workedNames = [], workedUnits = new Set(); let fleetOk = false;
  try { const f = await fetchFleet("status", { date }, { maxAgeMs: 10 * 60e3 }); fleetOk = (f.crews || []).length > 0;
    for (const c of f.crews || []) { for (const n of [c.lead, ...(c.members || [])]) if (n) workedNames.push(n); for (const u of unitCodes([c.trailer, c.truck].join(" "))) workedUnits.add(u); } } catch (e) {}
  try { const log = (await st.get("insp-log", { type: "json" })) || {}; for (const x of Object.values(log)) if (dateToLocal(new Date(x.at)).slice(0, 10) === date) { workedNames.push(x.by); workedUnits.add(String(x.unit).toUpperCase()); } } catch (e) {}
  const P = (await st.get("progress", { type: "json" })) || {}; const okNames = (P.attOk || {})[date] || [];
  const logged = Object.values(P.people || {}).filter((p) => (p.attendance || []).some((a) => a.date === date)).map((p) => p.name);
  // worked = their name shows on a Fleet App crew or inspection, or the truck/trailer they were on went out that day
  const missing = fleetOk ? sched.filter((x) => !workedNames.some((n) => sameP(n, x.name)) && !x.units.some((u) => workedUnits.has(u)) && !okNames.some((n) => sameP(n, x.name)) && !logged.some((n) => sameP(n, x.name))).map(({ name, job, truck }) => ({ name, job, truck })) : [];
  return { date, scheduled: sched.length, worked: workedNames.length, fleetOk, missing };
}

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req)) return json({ error: "unauthorized" }, 401);
  const st = strongStore(), KEY = "progress";
  const load = async () => (await st.get(KEY, { type: "json" })) || { people: {}, links: {} };

  if (req.method === "POST") {
    const b = await req.json().catch(() => null); if (!b) return json({ error: "bad request" }, 400);
    const P = await load(); P.people = P.people || {}; P.links = P.links || {};
    if (b.person) {
      const k = s(b.person, 60).toLowerCase(); const p = P.people[k] || (P.people[k] = { name: s(b.person, 60), checks: {}, notes: [] });
      if (b.stage && STAGES.includes(b.stage)) { if (p.stage !== b.stage) (p.history = p.history || []).push({ at: Date.now(), from: p.stage || "", to: b.stage }); p.stage = b.stage; }
      if (b.checks && typeof b.checks === "object") for (const [c, v] of Object.entries(b.checks)) { if (v) p.checks[s(c, 80)] = Date.now(); else delete p.checks[s(c, 80)]; }
      if (b.company !== undefined) { const c = s(b.company, 40); if (c) p.company = c; else delete p.company; (p.history = p.history || []).push({ at: Date.now(), from: "", to: c === "fh" ? "Moved to Firehouse Movers" : c ? "Moved to LLC · " + c : "Company set back to automatic" }); }
      if (b.note) p.notes.unshift({ at: Date.now(), text: s(b.note, 500), by: s(b.by, 40) });
      // employee file: certifications ({trainer, lead, verified, warehouse, driver}: {at, expires}), job title, phone, profile photo
      if (b.quals && typeof b.quals === "object") { p.quals = p.quals || {};
        for (const k of QUALS) if (k in b.quals) { const v = b.quals[k]; if (!v) delete p.quals[k]; else p.quals[k] = { at: /^\d{4}-\d{2}-\d{2}$/.test(v.at || "") ? v.at : (p.quals[k] && p.quals[k].at) || dateToLocal(new Date()).slice(0, 10), expires: /^\d{4}-\d{2}-\d{2}$/.test(v.expires || "") ? v.expires : "" }; } }
      if (b.title !== undefined) p.title = s(b.title, 60);
      if (b.phone !== undefined) p.phone = s(b.phone, 30);
      // a profile photo from a public GroupMe picture (i.groupme.com only): CHIEF fetches it, using GroupMe's smaller "preview" size
      if (b.photoUrl && !b.photo) { const u = String(b.photoUrl); if (!/^https:\/\/i\.groupme\.com\/[\w.\-]+$/.test(u)) return json({ error: "only i.groupme.com pictures" }, 400);
        let r = await fetch(u + ".preview").catch(() => null); if (!r || !r.ok) r = await fetch(u).catch(() => null);
        if (!r || !r.ok) return json({ error: "couldn't get that picture" }, 502);
        const type = (r.headers.get("content-type") || "image/jpeg").split(";")[0]; const buf = new Uint8Array(await r.arrayBuffer());
        if (!/^image\/(jpeg|png|webp)$/.test(type) || buf.length > 440000) return json({ error: "picture too big or not an image" }, 400);
        let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        b.photo = "data:" + type + ";base64," + btoa(bin); }
      if (b.photo) { const data = String(b.photo); if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 600000) return json({ error: "photo too big or not an image" }, 400);
        const id = crypto.randomUUID().slice(0, 12); if (p.photo) await st.delete("emp-face:" + p.photo).catch(() => {}); await st.setJSON("emp-face:" + id, { data }); p.photo = id; }
      if (b.removePhoto && p.photo) { await st.delete("emp-face:" + p.photo).catch(() => {}); delete p.photo; }
      // write-ups, reviews, trainings and attendance (each counts in the person's score)
      if (b.log && LOGS[b.log.kind]) { const L = b.log, arr = p[LOGS[L.kind]] = p[LOGS[L.kind]] || [];
        arr.unshift({ id: crypto.randomUUID().slice(0, 10), at: Date.now(), by: s(b.by, 40), date: /^\d{4}-\d{2}-\d{2}$/.test(L.date || "") ? L.date : dateToLocal(new Date()).slice(0, 10),
          type: s(L.type, 40), title: s(L.title, 120), note: s(L.note, 800), rating: Math.max(0, Math.min(5, +L.rating || 0)), severity: s(L.severity, 20) });
        p[LOGS[L.kind]] = arr.slice(0, 300); }
      if (b.removeLog && LOGS[b.removeLog.kind]) p[LOGS[b.removeLog.kind]] = (p[LOGS[b.removeLog.kind]] || []).filter((x) => x.id !== b.removeLog.id);
      if (b.removeNote) p.notes = p.notes.filter((n) => String(n.at) !== String(b.removeNote));
      // gift cards for good reviews, each with optional photos (photos saved on their own as "gift-photo:<id>")
      p.gifts = p.gifts || [];
      if (b.gift && typeof b.gift === "object") p.gifts.unshift({ id: crypto.randomUUID().slice(0, 12), at: Date.now(), date: s(b.gift.date, 10), amount: s(b.gift.amount, 20), card: s(b.gift.card, 40), reason: s(b.gift.reason, 300), reviews: (b.gift.reviews || []).map((x) => s(x, 120)).slice(0, 20), by: s(b.by, 40), photos: [] });
      if (b.removeGift) { const g = p.gifts.find((x) => x.id === b.removeGift); if (g) for (const ph of g.photos || []) await st.delete("gift-photo:" + ph).catch(() => {}); p.gifts = p.gifts.filter((x) => x.id !== b.removeGift); }
      if (b.giftPhoto && b.giftPhoto.gift) {
        const g = p.gifts.find((x) => x.id === b.giftPhoto.gift), data = String(b.giftPhoto.data || "");
        if (!g) return json({ error: "gift not found" }, 404);
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 1_500_000) return json({ error: "photo too big or not an image" }, 400);
        if ((g.photos || []).length >= 8) return json({ error: "8 photos max per gift card" }, 400);
        const id = crypto.randomUUID().slice(0, 12); await st.setJSON("gift-photo:" + id, { data, at: Date.now() }); (g.photos = g.photos || []).push(id);
      }
      // certificates of recognition given to this person (made on CHIEF's Certificates page)
      if (b.cert && typeof b.cert === "object") { const c = b.cert; p.certs = p.certs || [];
        p.certs.unshift({ id: crypto.randomUUID().slice(0, 12), at: Date.now(), by: s(b.by, 40), type: s(c.type, 20), title: s(c.title, 80), sub: s(c.sub, 120), name: s(c.name, 120), text: s(c.text, 1200), seal: s(c.seal, 40), year: s(c.year, 10),
          stats: (Array.isArray(c.stats) ? c.stats : []).slice(0, 3).map((x) => [s((x || [])[0], 20), s((x || [])[1], 40)]), signer: s(c.signer, 60), signerTitle: s(c.signerTitle, 60), date: s(c.date, 40), color: /^#[0-9a-f]{6}$/i.test(c.color || "") ? c.color : "#C8102E" });
        p.certs = p.certs.slice(0, 100); }
      if (b.removeCert) p.certs = (p.certs || []).filter((x) => x.id !== b.removeCert);
      // documents in this person's folder (any file up to ~1 MB: photos, PDFs, write-ups, certificates)
      p.docs = p.docs || [];
      if (b.doc && typeof b.doc === "object") {
        const data = String(b.doc.data || "");
        if (!/^data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 1_500_000) return json({ error: "file too big (1 MB max) or not readable" }, 400);
        if (p.docs.length >= 60) return json({ error: "60 documents max per person" }, 400);
        const id = crypto.randomUUID().slice(0, 12); await st.setJSON("emp-doc:" + id, { data, at: Date.now() });
        p.docs.unshift({ id, at: Date.now(), name: s(b.doc.name, 100) || "Document", type: s(b.doc.type, 60), size: Math.round(data.length * 0.75), label: s(b.doc.label, 60), by: s(b.by, 40) });
      }
      // achievement pictures (photo + caption), each image saved on its own as "ach-photo:<id>"
      p.achievements = p.achievements || [];
      if (b.achievement && typeof b.achievement === "object") {
        const data = String(b.achievement.data || "");
        if (!/^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 1_500_000) return json({ error: "picture too big (1 MB max) or not an image" }, 400);
        if (p.achievements.length >= 80) return json({ error: "80 pictures max per person" }, 400);
        const id = crypto.randomUUID().slice(0, 12); await st.setJSON("ach-photo:" + id, { data, at: Date.now() });
        p.achievements.unshift({ id, at: Date.now(), caption: s(b.achievement.caption, 160), date: s(b.achievement.date, 20), by: s(b.by, 40) });
      }
      if (b.removeAchievement) { p.achievements = p.achievements.filter((x) => x.id !== b.removeAchievement); await st.delete("ach-photo:" + b.removeAchievement).catch(() => {}); }
      if (b.removeDoc) { p.docs = p.docs.filter((x) => x.id !== b.removeDoc); await st.delete("emp-doc:" + b.removeDoc).catch(() => {}); }
      if (b.removePhoto && b.removePhoto.gift) { const g = p.gifts.find((x) => x.id === b.removePhoto.gift); if (g) { g.photos = (g.photos || []).filter((x) => x !== b.removePhoto.photo); await st.delete("gift-photo:" + b.removePhoto.photo).catch(() => {}); } }
      p.notes = p.notes.slice(0, 60); p.updatedAt = Date.now();
      await st.setJSON(KEY, P); return json({ ok: true, person: p });
    }
    // remove an employee from Crew Progress (their file is kept, so they can be restored) / restore them
    if (b.remove) { P.removed = P.removed || {}; P.removed[s(b.remove, 60).toLowerCase()] = { name: s(b.remove, 60), aliases: (b.aliases || []).map((x) => s(x, 60)).slice(0, 10), at: Date.now(), by: s(b.by, 40) }; await st.setJSON(KEY, P); return json({ ok: true }); }
    if (b.restore) { P.removed = P.removed || {}; delete P.removed[s(b.restore, 60).toLowerCase()]; await st.setJSON(KEY, P); return json({ ok: true }); }
    // add someone to the employee files by hand (new hire, office, warehouse)
    if (b.addPerson && b.addPerson.name) { const nm = s(b.addPerson.name, 60).trim(), k = nm.toLowerCase(); const p = P.people[k] || (P.people[k] = { name: nm, checks: {}, notes: [] });
      Object.assign(p, { added: Date.now(), title: s(b.addPerson.title, 60), company: s(b.addPerson.company, 40), phone: s(b.addPerson.phone, 30) });
      if (P.removed) delete P.removed[k]; await st.setJSON(KEY, P); return json({ ok: true, person: p }); }
    // leadership shown at the top of the employee files
    if (Array.isArray(b.leadership)) { P.leadership = b.leadership.slice(0, 12).map((x) => ({ name: s(x && x.name, 60), title: s(x && x.title, 60) })).filter((x) => x.name); await st.setJSON(KEY, P); return json({ ok: true, leadership: P.leadership }); }
    // scoring settings (weights, tiers, days counted)
    if (b.scoring && typeof b.scoring === "object") { const c = b.scoring, w = c.weights || {};
      P.scoring = { days: [30, 60, 90, 180].includes(+c.days) ? +c.days : 90, weights: Object.fromEntries(Object.keys(DEF_W).map((k) => [k, Math.max(0, Math.min(100, Math.round(+w[k] || 0)))])),
        tiers: { gold: Math.max(1, Math.min(100, +((c.tiers || {}).gold) || 85)), silver: Math.max(1, Math.min(100, +((c.tiers || {}).silver) || 70)), bronze: Math.max(1, Math.min(100, +((c.tiers || {}).bronze) || 55)) }, at: Date.now() };
      await st.setJSON(KEY, P); return json({ ok: true, scoring: P.scoring }); }
    // import trainings from a spreadsheet: [{name, training, date}]
    if (Array.isArray(b.importTrainings)) { let n = 0, dup = 0;
      for (const r of b.importTrainings.slice(0, 2000)) { const nm = s(r.name, 60), tr = s(r.training, 120); if (!nm || !tr) continue;
        const d = /^\d{4}-\d{2}-\d{2}$/.test(r.date || "") ? r.date : dateToLocal(new Date()).slice(0, 10), k = nm.toLowerCase();
        const p = P.people[k] || (P.people[k] = { name: nm, checks: {}, notes: [] }); p.trainings = p.trainings || [];
        if (p.trainings.some((x) => x.title.toLowerCase() === tr.toLowerCase() && x.date === d)) { dup++; continue; }
        p.trainings.unshift({ id: crypto.randomUUID().slice(0, 10), at: Date.now(), by: s(b.by, 40) || "Import", date: d, type: "Imported", title: tr, note: s(r.note, 300), rating: 0, severity: "" }); n++; }
      await st.setJSON(KEY, P); return json({ ok: true, added: n, skipped: dup }); }
    // attendance check: someone on the schedule worked after all (hides them from the check for that day)
    if (b.attOk && b.attOk.date && b.attOk.name) { P.attOk = P.attOk || {}; const d = s(b.attOk.date, 10); (P.attOk[d] = P.attOk[d] || []).push(s(b.attOk.name, 60));
      for (const k of Object.keys(P.attOk)) if (k < dateToLocal(new Date(Date.now() - 60 * 864e5)).slice(0, 10)) delete P.attOk[k];
      await st.setJSON(KEY, P); return json({ ok: true }); }
    // claims added, edited or removed by hand on a crew member's profile.
    //   {manualClaim:{id?, customer, num, ref, date, status, items, amount, people, lead, note}} → add or edit a claim CHIEF keeps itself
    //   {claimEdit:{key, people, lead, amount, note}}  → change who did a SmartMoving / Fleet App claim, its amount and note
    //   {claimRemove:{key, people, lead}}              → take it off someone's file (people left on it); a hand-added claim with nobody left is deleted
    // SmartMoving and the Fleet App are never changed: their claims only get CHIEF's own notes on top.
    const names = (x) => (Array.isArray(x) ? x : []).map((n) => s(n, 60)).filter(Boolean).slice(0, 12);
    const amt = (v) => { const n = +String(v == null ? "" : v).replace(/[^\d.]/g, ""); return n > 0 ? Math.round(n * 100) / 100 : 0; };
    if (b.manualClaim && typeof b.manualClaim === "object") {
      const m = b.manualClaim, MC = (await st.get("claims-manual", { type: "json" })) || {};
      const id = m.id && MC[s(m.id, 20)] ? s(m.id, 20) : crypto.randomUUID().slice(0, 12), was = MC[id] || {};
      const people = names(m.people); if (!s(m.customer, 80) && !s(m.ref, 20)) return json({ error: "add the customer or the job number" }, 400);
      MC[id] = { id, customer: s(m.customer, 80), num: s(m.num, 30), ref: s(m.ref, 20), date: /^\d{4}-\d{2}-\d{2}$/.test(m.date || "") ? m.date : dateToLocal(new Date()).slice(0, 10),
        status: s(m.status, 40) || "Open", items: (Array.isArray(m.items) ? m.items : String(m.items || "").split(/\n/)).map((x) => s(x, 160)).filter(Boolean).slice(0, 12),
        amount: amt(m.amount), people, lead: s(m.lead, 60) || people[0] || "", note: s(m.note, 600), by: was.by || s(b.by, 40), at: was.at || Date.now(), edited: was.at ? Date.now() : undefined };
      await st.setJSON("claims-manual", MC); return json({ ok: true, claim: MC[id] });
    }
    if (b.claimEdit && b.claimEdit.key) {
      const k = s(b.claimEdit.key, 60), e = b.claimEdit;
      if (k.startsWith("mn:")) return json({ error: "use manualClaim for claims added by hand" }, 400);
      if (Array.isArray(e.people)) P.links[k] = { people: names(e.people), lead: s(e.lead, 60), at: Date.now(), manual: true };
      P.claimEdits = P.claimEdits || {}; P.claimEdits[k] = { amount: amt(e.amount), note: s(e.note, 600), at: Date.now(), by: s(b.by, 40) };
      if (!P.claimEdits[k].amount && !P.claimEdits[k].note) delete P.claimEdits[k];
      await st.setJSON(KEY, P); return json({ ok: true });
    }
    if (b.claimRemove && b.claimRemove.key) {
      const k = s(b.claimRemove.key, 60), left = names(b.claimRemove.people), lead = s(b.claimRemove.lead, 60);
      if (k.startsWith("mn:")) { const MC = (await st.get("claims-manual", { type: "json" })) || {}, id = k.slice(3);
        if (MC[id]) { if (left.length) { MC[id].people = left; MC[id].lead = left.includes(MC[id].lead) ? MC[id].lead : lead || left[0]; } else delete MC[id]; await st.setJSON("claims-manual", MC); }
        return json({ ok: true, deleted: !left.length }); }
      P.links[k] = { people: left, lead: left.includes(lead) ? lead : left[0] || "", at: Date.now(), manual: true };
      await st.setJSON(KEY, P); return json({ ok: true });
    }
    if (b.claim) {
      P.links[s(b.claim, 60)] = { people: (b.people || []).map((x) => s(x, 60)).filter(Boolean).slice(0, 12), lead: s(b.lead, 60), at: Date.now(), manual: true };
      await st.setJSON(KEY, P); return json({ ok: true, link: P.links[s(b.claim, 60)] });
    }
    return json({ error: "nothing to do" }, 400);
  }

  // GET
  const qs = new URL(req.url).searchParams;
  if (qs.get("attcheck")) { const d = /^\d{4}-\d{2}-\d{2}$/.test(qs.get("attcheck")) ? qs.get("attcheck") : dateToLocal(new Date()).slice(0, 10); return json(await attendanceCheck(d)); }
  // Jobs a person worked, from CHIEF's SmartMoving jobs (crew history + today's board), for the "Add a claim" pick list. Read only.
  if (qs.get("smjobs")) {
    const want = String(qs.get("names") || "").split("|").map((n) => nk(n)).filter(Boolean).slice(0, 8);
    const hit = (n) => { const k = nk(n); if (!k) return false; return want.some((w) => w === k || (!w.includes(" ") || !k.includes(" ")) && w.split(" ")[0] === k.split(" ")[0]); };
    let state = { jobs: [] }; try { ({ state } = await loadState()); } catch (e) {}
    const hist = await crewHistory().catch(() => ({})), today = dateToLocal(new Date()).slice(0, 10), st = strongStore();
    // customer names CHIEF has seen for each SmartMoving job number (kept apart from the crew history, which other features share)
    const names = (await st.get("job-customers", { type: "json" })) || {}; let ch = false;
    for (const j of state.jobs || []) { const b = String(j.smNum || "").split("-")[0]; if (b && j.customer && names[b] !== s(j.customer, 80)) { names[b] = s(j.customer, 80); ch = true; } }
    if (ch) { try { await st.setJSON("job-customers", names); } catch (e) {} }
    const cd = await claimsData().catch(() => ({ sm: { claims: [] } }));
    for (const c of (cd.sm && cd.sm.claims) || []) { const b = String(c.ref || "").split("-")[0]; if (b && c.claimant && !names[b]) names[b] = s(c.claimant, 80); }
    const seen = new Map();
    const take = (j, cust) => { if (!j || !j.smNum || !j.date || j.date > today) return;
      const leads = [j.lead, j.lead2, ...(j.more || []).map((m) => m && m.lead)].filter(Boolean), crew = [...new Set([...leads, ...(j.movers || [])])];
      if (!crew.some(hit)) return;
      seen.set(j.smNum + "|" + j.date, { num: String(j.smNum), date: j.date, type: j.type || "", customer: cust || names[String(j.smNum).split("-")[0]] || "", lead: leads[0] || "", crew, asLead: leads.some(hit) }); };
    for (const list of Object.values(hist)) for (const j of list || []) take(j);
    for (const j of state.jobs || []) take(j, j.customer);
    return json({ jobs: [...seen.values()].sort((a, b) => b.date.localeCompare(a.date) || b.num.localeCompare(a.num)).slice(0, 60) });
  }
  const url = new URL(req.url);
  if (url.pathname.endsWith("/face")) { const id = s(url.searchParams.get("id"), 20); const d = id ? await st.get("emp-face:" + id, { type: "json" }) : null; return d ? json({ data: d.data }) : json({ error: "not found" }, 404); }
  if (url.pathname.endsWith("/doc")) { const id = s(url.searchParams.get("id"), 20); const d = id ? await st.get("emp-doc:" + id, { type: "json" }) : null; return d ? json({ data: d.data }) : json({ error: "not found" }, 404); }
  if (url.pathname.endsWith("/ach")) { const id = s(url.searchParams.get("id"), 20); const ph = id ? await st.get("ach-photo:" + id, { type: "json" }) : null; return ph ? new Response(JSON.stringify({ data: ph.data }), { headers: { "content-type": "application/json", "cache-control": "private, max-age=86400" } }) : json({ error: "not found" }, 404); }
  if (url.pathname.endsWith("/photo")) { const id = s(url.searchParams.get("id"), 20); const ph = id ? await st.get("gift-photo:" + id, { type: "json" }) : null; return ph ? json({ data: ph.data }) : json({ error: "not found" }, 404); }
  const [P, { days }, cd] = await Promise.all([load(), crewDays(), claimsData()]);
  let state = { jobs: [], crew: [] }; try { ({ state } = await loadState()); } catch (e) {}
  const hist = await crewHistory().catch(() => ({}));
  // job numbers from SmartMoving claims and from the Fleet App's crew reports, so both find the crew that did the job
  const refs = [...(cd.sm.claims || []).map((c) => c.ref), ...(cd.fleet || []).map((f) => f.jobNum || f.job || "")];
  const crewOf = (js) => js.flatMap((j) => [[j.lead, true], [j.lead2, true], ...(j.more || []).map((m) => [m.lead, true]), ...(j.movers || []).map((m) => [m, false])]).filter(([n]) => n);
  const money = (items) => Math.round(items.reduce((t, i) => t + (+String((i && i.amount) || "").replace(/[^\d.]/g, "") || 0), 0));
  const jobs = claimJobs(state, refs, hist);
  const claims = [];
  for (const c of cd.sm.claims || []) {
    const key = "sm:" + c.num, link = (P.links || {})[key], js = jobs[String(c.ref || "").split("-")[0]] || [];
    const auto = crewOf(js);
    claims.push({ key, kind: "sm", id: c.id || "", num: c.num, customer: c.claimant, amount: money((cd.details[c.id] || {}).items || []), ref: c.ref, received: c.received, status: c.status, lifecycle: c.lifecycle, date: (js[0] && js[0].date) || "",
      people: link ? link.people : [...new Set(auto.map(([n]) => n))], leads: link ? [link.lead].filter(Boolean) : [...new Set(auto.filter(([, l]) => l).map(([n]) => n))], manual: !!(link && link.manual),
      items: ((cd.details[c.id] || {}).items || []).map((i) => [i.item || i.commodity, i.damage].filter(Boolean).join(" — ")).slice(0, 6) });
  }
  for (const f of cd.fleet || []) {
    const key = "fl:" + (f.id || f.at), link = (P.links || {})[key];
    // the crew on the report, or else everyone on the job it names (same as SmartMoving claims)
    let crew = [].concat(f.crew || []).map((x) => typeof x === "string" ? x : (x && (x.name || x.lead)) || "").filter(Boolean), leads = crew.slice(0, 1);
    if (!crew.length) { const js = jobs[String(f.jobNum || f.job || "").split("-")[0]] || [], auto = crewOf(js); crew = [...new Set(auto.map(([n]) => n))]; leads = [...new Set(auto.filter(([, l]) => l).map(([n]) => n))]; }
    claims.push({ key, kind: "fleet", num: "Crew report", customer: f.customer || f.claimant || "", ref: f.jobNum || f.job || "", received: f.at ? dateToLocal(new Date(f.at)).slice(0, 10) : "", status: f.officeStatus || f.status || "", date: f.at ? dateToLocal(new Date(f.at)).slice(0, 10) : "",
      amount: money([].concat(f.items || []).filter((i) => i && typeof i === "object")),
      people: link ? link.people : crew, leads: link ? [link.lead].filter(Boolean) : leads, manual: !!(link && link.manual), items: [].concat(f.items || []).map((i) => typeof i === "string" ? i : [i.item, i.damage].filter(Boolean).join(" — ")).slice(0, 6) });
  }
  // every claim ever seen is kept here, so a crew member's file still has it after SmartMoving or the Fleet App drop it
  try { const arch = (await st.get("claims-archive", { type: "json" })) || {}; let ch = false; const seen = new Set(claims.map((c) => c.key));
    for (const c of claims) { const prev = arch[c.key]; if (!prev || JSON.stringify(prev) !== JSON.stringify(c)) { arch[c.key] = c; ch = true; } }
    for (const [k, c] of Object.entries(arch)) if (!seen.has(k)) { const link = (P.links || {})[k]; claims.push(link ? { ...c, people: link.people, leads: [link.lead].filter(Boolean), manual: true, archived: true } : { ...c, archived: true }); }
    if (ch) await st.setJSON("claims-archive", arch); } catch (e) {}
  // your own changes on SmartMoving / Fleet App claims (amount, note), then the claims you added by hand
  for (const c of claims) { const e = (P.claimEdits || {})[c.key]; if (e) { if (e.amount) c.amount = e.amount; if (e.note) c.note = e.note; c.edited = true; } }
  try { const MC = (await st.get("claims-manual", { type: "json" })) || {};
    for (const m of Object.values(MC)) claims.push({ key: "mn:" + m.id, kind: "manual", id: m.id, num: m.num || "Added in CHIEF", customer: m.customer, ref: m.ref, received: m.date, date: m.date, status: m.status,
      items: m.items || [], amount: m.amount || 0, people: m.people || [], leads: [m.lead].filter(Boolean), manual: true, note: m.note || "", by: m.by || "" }); } catch (e) {}
  const reviews = Object.values((await st.get("reviews", { type: "json" })) || {}).map((r) => ({ name: r.name, date: r.date, stars: r.stars, source: r.source, job: r.job, crew: r.crew || [], text: (r.text || "").slice(0, 300) }));
  return json({ store: P, days, claims, reviews, stages: STAGES, scoring: Object.assign({ days: 90, weights: DEF_W, tiers: { gold: 85, silver: 70, bronze: 55 } }, P.scoring || {}), roster: (state.crew || []).map((c) => ({ name: c.name, short: c.short || "", role: c.role || "", company: c.company || "" })) });
};

export const config = { path: ["/api/progress", "/api/progress/ach", "/api/progress/photo", "/api/progress/doc", "/api/progress/face"] };
