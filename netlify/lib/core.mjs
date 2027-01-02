// Shared server code for CHIEF: storage, auth, merging, time zones, validation, notifications.
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

export const COLS = ["events", "reminders", "notes", "crew", "emails", "duties", "docs", "tips", "jobs"];
export const TZ = process.env.CHIEF_TIMEZONE || "America/Chicago";

export const DEFAULT_STATE = {
  events: [], reminders: [], notes: [], crew: [], emails: [], duties: [], docs: [], tips: [], jobs: [], chat: [], tombstones: {},
  settings: {
    address: "Sir", business: "Firehouse Movers", voice: true, voiceName: "",
    team: "Leon: box deliveries\nJulian & Stephen: on-site estimates and virtual surveys\nKaylin Ann: marketing, networking and LTRE",
  },
};

/* ---------- responses ---------- */
export const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...extra },
  });
export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-api-key, authorization, x-chief-pass, x-import-token",
  "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
};

/* ---------- auth ---------- */
function safeEqual(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// The CHIEF web app signs in with the app password.
export function isAppUser(req) {
  // CHIEF_OPEN=1 in Netlify: no password needed to open CHIEF (delete it to turn the password back on)
  if (process.env.CHIEF_OPEN === "1") return true;
  return safeEqual(req.headers.get("x-chief-pass"), process.env.CHIEF_PASSWORD);
}
// Outside apps use the API key: x-api-key header, "Authorization: Bearer <key>", or ?key=<key>.
export function isApiClient(req) {
  const key = process.env.CHIEF_API_KEY;
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const q = new URL(req.url).searchParams.get("key");
  return safeEqual(req.headers.get("x-api-key"), key) || safeEqual(bearer, key) || safeEqual(q, key);
}

/* ---------- storage ---------- */
const store = () => getStore("chief");

export async function loadState() {
  const r = await store().getWithMetadata("state", { type: "json" });
  const data = r && r.data ? r.data : null;
  return { state: normalizeState(data), etag: r ? r.etag : undefined, rev: (data && data.rev) || 0 };
}
export function normalizeState(s) {
  const out = JSON.parse(JSON.stringify(DEFAULT_STATE));
  if (s && typeof s === "object") {
    for (const c of COLS) if (Array.isArray(s[c])) out[c] = s[c];
    if (Array.isArray(s.chat)) out.chat = s.chat.slice(-20);
    if (s.tombstones && typeof s.tombstones === "object") out.tombstones = s.tombstones;
    out.settings = { ...out.settings, ...(s.settings || {}) };
    if (s.rev) out.rev = s.rev;
  }
  return out;
}

// Read-modify-write with a retry if someone else wrote in between.
export async function updateState(fn) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { state, etag } = await loadState();
    const result = await fn(state);
    state.rev = (state.rev || 0) + 1;
    pruneTombstones(state);
    const opts = etag ? { onlyIfMatch: etag } : { onlyIfNew: true };
    let res;
    try { res = await store().setJSON("state", state, opts); }
    catch (e) { res = await store().setJSON("state", state); } // older blobs versions: no conditional writes
    if (!res || res.modified !== false) return { state, result };
  }
  throw new Error("busy, try again");
}

export async function getJSON(key, fallback) {
  const v = await store().get(key, { type: "json" });
  return v ?? fallback;
}
export async function setJSON(key, value) { return store().setJSON(key, value); }

/* ---------- merging (same rules as the web app) ---------- */
// Newest updatedAt wins per item; a deletion (tombstone) removes items not edited after it.
export function mergeStates(base, incoming) {
  const out = normalizeState(base);
  const inc = normalizeState(incoming);
  out.tombstones = { ...out.tombstones };
  for (const [id, t] of Object.entries(inc.tombstones || {})) out.tombstones[id] = Math.max(out.tombstones[id] || 0, t);
  for (const c of COLS) {
    const map = new Map();
    for (const it of out[c]) if (it && it.id) map.set(it.id, it);
    for (const it of inc[c]) {
      if (!it || !it.id) continue;
      const cur = map.get(it.id);
      if (!cur || (it.updatedAt || 0) >= (cur.updatedAt || 0)) map.set(it.id, it);
    }
    out[c] = [...map.values()].filter((it) => !(out.tombstones[it.id] && out.tombstones[it.id] >= (it.updatedAt || 0)));
  }
  if ((inc.settings.updatedAt || 0) >= (out.settings.updatedAt || 0)) out.settings = inc.settings;
  if (incoming && Array.isArray(incoming.chat)) out.chat = incoming.chat.slice(-20);
  out.rev = Math.max(base?.rev || 0, incoming?.rev || 0);
  dedupeCrew(out);
  dedupeEvents(out);
  return out;
}
/* ---------- one SmartMoving calendar item, one event ---------- */
// Two CHIEF tabs (or the computer and the phone) importing the SmartMoving office calendar at the same moment each
// added their own copy. Copies share the same SmartMoving key (title + time + slot); keep the newest, tombstone the rest.
export function dedupeEvents(state) {
  const list = Array.isArray(state && state.events) ? state.events : null; if (!list) return 0;
  const keep = new Map(), drop = new Set();
  const k = (e) => (e && e.smKey ? "k:" + String(e.smKey).toLowerCase() : e && e.source === "SmartMoving" && e.title && e.start ? "t:" + String(e.title).toLowerCase().trim() + "|" + e.start + "|" + String(e.owner || "").toLowerCase() : "");
  for (const e of list) { const key = k(e); if (!key) continue; const cur = keep.get(key);
    if (!cur) { keep.set(key, e); continue; }
    const better = (e.updatedAt || 0) > (cur.updatedAt || 0) || ((e.updatedAt || 0) === (cur.updatedAt || 0) && String(e.id) < String(cur.id));
    if (better) { drop.add(cur.id); keep.set(key, e); } else drop.add(e.id); }
  if (!drop.size) return 0;
  const now = Date.now(); state.tombstones = state.tombstones || {};
  for (const id of drop) state.tombstones[id] = now;
  state.events = list.filter((e) => !drop.has(e.id));
  return drop.size;
}
/* ---------- one person, one line on the Team list ---------- */
// Same name (dots, case and spaces ignored) = same person. A short board name ("Mark V.", "Alberto")
// folds into the one full name it can only mean. Extra copies are removed and tombstoned so no device brings them back.
export function dedupeCrew(state) {
  const list = Array.isArray(state && state.crew) ? state.crew : null; if (!list) return 0;
  const nd = (x) => String(x || "").toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  const co = (c) => c.company || "Firehouse";
  const score = (c) => (c.phone ? 4 : 0) + (c.role ? 1 : 0) + (c.company ? 1 : 0) + (nd(c.name).split(" ").length > 1 ? 2 : 0) + (c.updatedAt || 0) / 1e15;
  const keep = new Map(), into = new Map();
  for (const c of list) { if (!c || !c.id) continue; const k = nd(c.name); if (!k) continue;
    const cur = keep.get(k); if (!cur) { keep.set(k, c); continue; }
    if (score(c) > score(cur)) { into.set(cur.id, c); keep.set(k, c); } else into.set(c.id, cur); }
  const full = [...keep.values()].filter((c) => { const p = nd(c.name).split(" "); return p.length >= 2 && p[p.length - 1].length > 1; });
  for (const [k, c] of [...keep]) { const p = k.split(" ");
    if (!(p.length === 1 || (p.length === 2 && p[1].length === 1))) continue;
    const m = full.filter((f) => { const q = nd(f.name).split(" "); return q[0] === p[0] && (p.length === 1 || q[q.length - 1][0] === p[1]) && (co(f) === co(c) || co(c) === "LLC" || co(f) === "LLC"); });
    if (m.length === 1) { into.set(c.id, m[0]); keep.delete(k); if (!m[0].short) m[0].short = c.name; } }
  // same phone number, or every word of one name inside the other ("David Suazo" / "David Suazo Antunez", "Alvarado Marcos (mover)")
  const tk=c=>nd(String(c.name).replace(/\(.*?\)/g,"")).split(" ").filter(t=>t.length>1), ph=c=>String(c.phone||"").replace(/\D/g,"").slice(-10);
  const better=(a,b)=>(!!ph(a)-!!ph(b))||((/\(/.test(b.name))-(/\(/.test(a.name)))||((tk(a).length>1)-(tk(b).length>1))||(tk(b).length-tk(a).length)||(score(a)-score(b));
  const rest=[...keep.values()];
  // Normalize each person once rather than repeating the same regex work for every pair.
  const tokens=rest.map(tk), phones=rest.map(ph);
  for(let i=0;i<rest.length;i++) for(let j=i+1;j<rest.length;j++){ const a=rest[i], b=rest[j]; if(into.has(a.id)||into.has(b.id)) continue;
    const A=tokens[i], B=tokens[j], sub=(x,y)=>x.length>=2&&x.every(t=>y.includes(t)), pa=phones[i], pb=phones[j];
    if(!((pa.length===10&&pa===pb)||((sub(A,B)||sub(B,A))&&(!pa||!pb||pa===pb)))) continue;
    const [w,l]=better(a,b)>=0?[a,b]:[b,a]; into.set(l.id,w); w.aka=[...new Set([...(w.aka||[]),l.name])];
    if(!w.short&&tk(l).length===1) w.short=l.name; }
  if(!into.size) return 0;
  const root = (c) => { let x = c, n = 0; while (into.has(x.id) && n++ < 10) x = into.get(x.id); return x; };
  const now = Date.now(); state.tombstones = state.tombstones || {};
  for (const c of list) { if (!c || !into.has(c.id)) continue; const t = root(c); if (t === c) continue;
    for (const f of ["phone", "role", "company", "short"]) if (!t[f] && c[f]) t[f] = c[f];
    const cp = nd(c.name).split(" "); if (!t.short && nd(c.name) !== nd(t.name) && (cp.length === 1 || (cp.length === 2 && cp[1].length === 1))) t.short = c.name;
    t.updatedAt = now; state.tombstones[c.id] = now; }
  const before = list.length; state.crew = list.filter((c) => c && !into.has(c.id));
  return before - state.crew.length;
}
function pruneTombstones(state) {
  const cutoff = Date.now() - 60 * 864e5;
  for (const [id, t] of Object.entries(state.tombstones || {})) if (t < cutoff) delete state.tombstones[id];
}

/* ---------- time zones ---------- */
// CHIEF stores times as local wall-clock strings "YYYY-MM-DDTHH:mm" in CHIEF_TIMEZONE.
function tzOffsetMs(date, tz = TZ) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(date).map((x) => [x.type, x.value])
  );
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUTC - Math.floor(date.getTime() / 1000) * 1000;
}
export function localToDate(str, tz = TZ) {
  const m = String(str || "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let t = guess - tzOffsetMs(new Date(guess), tz);
  t = guess - tzOffsetMs(new Date(t), tz); // second pass handles DST edges
  return new Date(t);
}
export function dateToLocal(d, tz = TZ) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(d).map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day}T${String(+p.hour % 24).padStart(2, "0")}:${p.minute}`;
}
// Accepts "2026-11-14T08:00" (already local), any ISO string with Z/offset, or "11/14/2026 8:00 AM".
export function toLocalString(v) {
  if (!v) return "";
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) return s.slice(0, 16);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + "T09:00";
  const d = new Date(s);
  return isNaN(d) ? "" : dateToLocal(d);
}
export function fmtTime(local) {
  const d = localToDate(local);
  return d ? d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }) : "";
}
export function fmtDay(local) {
  const d = localToDate(local);
  return d ? d.toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" }) : "";
}

/* ---------- items ---------- */
export const uid = () => crypto.randomBytes(6).toString("hex");
const str = (v, max = 2000) => (v == null ? "" : String(v).slice(0, max));
const REPEATS = ["", "daily", "weekdays", "weekly"];

// Turns whatever an outside app sends into a clean CHIEF item. Returns {item} or {error}.
export function buildItem(col, b, existing = {}) {
  b = b || {};
  const base = { ...existing, id: existing.id || uid(), updatedAt: Date.now() };
  const has = (k) => b[k] !== undefined;
  switch (col) {
    case "events": {
      const it = { alerted: false, ...base };
      if (has("title")) it.title = str(b.title, 300);
      if (has("start")) it.start = toLocalString(b.start);
      for (const k of ["location", "kind", "owner", "customer", "phone", "email", "notes", "source"]) if (has(k)) it[k] = str(b[k], 500);
      if (has("smKey")) it.smKey = str(b.smKey, 300);
      if (has("smOffice")) it.smOffice = !!b.smOffice;
      if (has("type")) it.kind = str(b.type, 100);
      if (!it.title) return { error: "title is required" };
      if (!it.start) return { error: "start is required (e.g. 2026-11-14T08:00)" };
      if (has("start")) it.alerted = false;
      return { item: it };
    }
    case "reminders": {
      const it = { done: false, fired: false, crewName: "", repeat: "", ...base };
      if (has("text")) it.text = str(b.text, 500);
      if (has("due")) { it.due = toLocalString(b.due); it.fired = false; }
      const crew = b.crewName ?? b.crew_name ?? b.crew;
      if (crew !== undefined) it.crewName = str(crew, 100);
      if (has("repeat")) it.repeat = REPEATS.includes(b.repeat) ? b.repeat : "";
      if (has("done")) it.done = !!b.done;
      if (!it.text) return { error: "text is required" };
      if (!it.due) return { error: "due is required (e.g. 2026-11-14T16:00)" };
      return { item: it };
    }
    case "notes": {
      const it = { created: existing.created || new Date().toISOString(), ...base };
      if (has("text")) it.text = str(b.text, 5000);
      if (!it.text) return { error: "text is required" };
      return { item: it };
    }
    case "crew": {
      const it = { phone: "", role: "", ...base };
      for (const k of ["name", "phone", "role", "company", "short"]) if (has(k)) it[k] = str(b[k], 200);
      if (!it.name) return { error: "name is required" };
      return { item: it };
    }
    case "emails": {
      const it = { status: "draft", alerted: false, ...base };
      for (const k of ["to", "subject"]) if (has(k)) it[k] = str(b[k], 500);
      if (has("body")) it.body = str(b.body, 20000);
      const send = b.sendAt ?? b.send_at;
      if (send !== undefined) { it.sendAt = toLocalString(send); it.alerted = false; }
      if (has("status")) it.status = b.status === "sent" ? "sent" : "draft";
      if (!it.subject) return { error: "subject is required" };
      return { item: it };
    }
    case "duties": {
      const it = { lastDone: "", alertedOn: "", ...base };
      if (has("text")) it.text = str(b.text, 300);
      if (has("time")) it.time = /^\d{2}:\d{2}$/.test(b.time || "") ? b.time : "";
      if (!it.text) return { error: "text is required" };
      return { item: it };
    }
    case "jobs": {
      // SmartMoving jobs: confirmation status and crew (other apps can add or update them)
      const it = { status: "new", check: {}, movers: [], log: [], added: existing.added || Date.now(), ...base };
      for (const k of ["smNum", "customer", "phone", "email", "date", "time", "type", "from", "to", "hours", "lead", "truck", "notes", "valuation"]) if (has(k)) it[k] = str(b[k], 400);
      if (has("order")) it.order = [1, 2, 3].includes(+b.order) ? +b.order : "";
      if (has("trucks")) it.trucks = Number(b.trucks) || "";
      if (has("movers")) it.movers = Array.isArray(b.movers) ? b.movers.map((m) => str(m, 80)).filter(Boolean).slice(0, 12) : [];
      if (has("status")) it.status = ["new", "vm", "text", "confirmed", "issue"].includes(b.status) ? b.status : "new";
      if (!it.customer && !it.smNum) return { error: "customer or smNum is required" };
      return { item: it };
    }
    case "tips": {
      // Your own moving tips (shown on the Moving Tips page).
      const it = { cat: "mine", why: "", added: existing.added || Date.now(), ...base };
      if (has("text")) it.text = str(b.text, 600);
      if (has("cat")) it.cat = str(b.cat, 40);
      if (has("why")) it.why = str(b.why, 300);
      if (!it.text) return { error: "text is required" };
      return { item: it };
    }
    case "docs": {
      // Through the API you can add links (files are uploaded in the CHIEF app).
      const it = { kind: "link", added: existing.added || Date.now(), jobId: "", note: "", ...base };
      if (it.kind === "link" && has("url")) {
        const u = str(b.url, 2000);
        if (!/^https?:\/\//i.test(u)) return { error: "url must start with https://" };
        it.url = u;
      }
      for (const k of ["name", "note"]) if (has(k)) it[k] = str(b[k], 300);
      const job = b.jobId ?? b.job_id ?? b.eventId;
      if (job !== undefined) it.jobId = str(job, 100);
      if (it.kind === "link" && !it.url) return { error: "url is required" };
      if (!it.name) it.name = it.url || "Document";
      return { item: it };
    }
  }
  return { error: "unknown collection" };
}

/* ---------- SmartMoving ---------- */
export function classifyJob(title) {
  const t = String(title || "").toLowerCase();
  if (/\bmove\b|moving|local|long distance|labor only|packing/.test(t)) return "Move";
  if (/box deliver/.test(t)) return "Box Delivery";
  if (/survey/.test(t)) return "Virtual Survey";
  if (/estimate/.test(t)) return "On-Site Estimate";
  if (/ltre/.test(t)) return "LTRE";
  if (/marketing|content/.test(t)) return "Marketing";
  if (/chamber|\bkw\b|keller|c21|century|network|luncheon|lunch|happy hour|potluck|fundraiser|party|realty|meeting|sponsor/.test(t)) return "Networking";
  return "Service";
}
export function ownerFor(type, team) {
  const kw = { "Box Delivery": /box/, "Virtual Survey": /survey/, "On-Site Estimate": /estimate/, LTRE: /ltre/, Networking: /network|chamber|event/, Marketing: /marketing|content/ }[type];
  if (!kw) return "";
  for (const line of String(team || "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0 && kw.test(line.slice(i + 1).toLowerCase())) return line.slice(0, i).trim();
  }
  return "";
}
function flatten(obj, prefix = "", out = {}) {
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const key = (prefix ? prefix + "." : "") + k;
      if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
      else out[key.toLowerCase()] = v;
    }
  }
  return out;
}
function pick(flat, patterns) {
  for (const rx of patterns) for (const [k, v] of Object.entries(flat)) if (rx.test(k) && v !== null && v !== "" && typeof v !== "object") return v;
  return "";
}
// Maps a SmartMoving webhook (or a Zapier/Make payload) onto a CHIEF event. Field names vary, so this matches loosely.
export function jobFromPayload(p) {
  const f = flatten(p);
  const date = pick(f, [/(servicedate|movedate|jobdate|scheduleddate|startdate|start_date|move_date|service_date|job_date)$/, /(^|\.)(start|date)$/, /date/]);
  const time = pick(f, [/(arrivalwindowstart|arrivaltime|starttime|start_time|arrival_time)$/, /time$/]);
  let start = toLocalString(date);
  if (start && time && /\d/.test(String(time)) && !/T\d{2}:\d{2}/.test(String(date))) {
    const d = new Date(`${String(date).slice(0, 10)} ${time}`);
    if (!isNaN(d)) start = start.slice(0, 10) + "T" + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  const first = pick(f, [/customer.*first|firstname|first_name/]), last = pick(f, [/customer.*last|lastname|last_name/]);
  const customer = String(
    pick(f, [/customer.*(fullname|full_name)$|customername$|customer_name$|customer\.name$/]) ||
    [first, last].filter(Boolean).join(" ") ||
    pick(f, [/^name$|contact.*(fullname|name)$/])
  ).trim();
  const typeRaw = String(pick(f, [/(jobtype|servicetype|movetype|job_type|service_type|type)$/, /event$|title$/]) || "");
  let type = typeRaw ? classifyJob(typeRaw) : "Move";
  if (type === "Service" && typeRaw) type = typeRaw.slice(0, 60);
  const jobId = pick(f, [/(jobnumber|job_number|jobid|job_id|opportunityid|opportunity_id|quotenumber)$/, /(^|\.)id$/]);
  const origin = pick(f, [/origin.*(fulladdress|addressfull|address_full|full)$/, /origin.*address|pickup.*address|origin$/]);
  const dest = pick(f, [/destination.*(fulladdress|addressfull|address_full|full)$/, /destination.*address|dropoff.*address|destination$/]);
  return {
    jobId: jobId ? String(jobId) : "",
    title: `${type}${customer ? " — " + customer : ""}`,
    type, customer, start,
    location: [origin, dest].filter(Boolean).join(" → "),
    phone: String(pick(f, [/(phonenumber|phone_number|mobile|cell|phone)$/]) || ""),
    email: String(pick(f, [/email/]) || ""),
    notes: String(pick(f, [/(crewnotes|crew_notes|notes|comments)$/]) || "").slice(0, 300),
    crewLead: String(pick(f, [/crewlead|crew_lead|foreman|crew.*leader/]) || ""),
  };
}
export function confirmationEmail(ev, business) {
  const d = localToDate(ev.start);
  const day = d.toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric" });
  const first = (ev.customer || "").split(/\s+/)[0] || "there";
  const what = /estimate|survey/i.test(ev.kind || "") ? "estimate" : /box/i.test(ev.kind || "") ? "box delivery" : "move";
  const sendAt = dateToLocal(new Date(Math.max(Date.now() + 60e3, d.getTime() - 36 * 3600e3)));
  return {
    to: ev.email,
    subject: `Confirming your ${what} with ${business || "our team"} on ${day}`,
    body: `Hi ${first},\n\nThis is a quick note to confirm your ${what} with ${business || "our team"} on ${day} at ${fmtTime(ev.start)}${ev.location ? ` at ${ev.location}` : ""}.\n\nIf anything has changed or you have questions, just reply to this email or give us a call.\n\nThanks,\n`,
    sendAt,
  };
}

/* ---------- notifications ---------- */
// ntfy (free push app) and/or Twilio SMS, whichever is configured.
// The same alert from two open CHIEF pages (or two quick saves) within 2 minutes goes out once.
// Claimed with a conditional write, so two copies arriving at the same moment can't both win.
// Tell you once: an alert (or a job line inside a combined alert) that already went out in the last 18 hours is not sent again.
// This also covers a 5-minute check that got cut off after sending, before it could note that it sent.
const ONCE_MS = 18 * 3600e3;
const onceKey = (t) => crypto.createHash("sha1").update(String(t).toLowerCase().replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
async function claimAlert(title, message, once) {
  let st; try { st = getStore({ name: "chief", consistency: "strong" }); } catch (e) { st = getStore("chief"); }
  const whole = onceKey(title + "\n" + message);
  const lines = String(message || "").split("\n").map((l) => l.replace(/^[•\-\s]+/, "").trim()).filter((l) => /#\d{5,8}-\d+/.test(l));
  // a crew change tells you once per job (crews get shuffled several times in the morning); other lines once per exact text
  const lineKey = (l) => { const m = l.match(/#(\d{5,8}-\d+)\s+crew:/i); return onceKey(m ? "crew:" + m[1] : "line:" + l); };
  for (let i = 0; i < 4; i++) {
    const r = await st.getWithMetadata("alert-once", { type: "json" }).catch(() => null);
    const now = Date.now(), seen = (r && r.data) || {};
    for (const [k, t] of Object.entries(seen)) if (now - t > ONCE_MS) delete seen[k];
    if (seen[whole]) return { send: false };
    const onceK = once ? onceKey("once:" + once) : ""; if (onceK && seen[onceK]) return { send: false };
    // a combined alert: drop the job lines already sent; skip it if none are new
    let keep = null;
    if (lines.length > 1) {
      const fresh = lines.filter((l) => !seen[lineKey(l)]);
      if (!fresh.length) return { send: false };
      if (fresh.length < lines.length) keep = fresh;
    } else if (lines.length === 1 && seen[lineKey(lines[0])]) return { send: false };
    seen[whole] = now; if (onceK) seen[onceK] = now; lines.forEach((l) => { seen[lineKey(l)] = now; });
    const keys = Object.keys(seen); if (keys.length > 3000) keys.sort((x, y) => seen[x] - seen[y]).slice(0, keys.length - 3000).forEach((k) => delete seen[k]);
    const opts = r && r.etag ? { onlyIfMatch: r.etag } : { onlyIfNew: true };
    let res; try { res = await st.setJSON("alert-once", seen, opts); } catch (e) { return { send: true, keep }; }
    if (!res || res.modified !== false) return { send: true, keep };
  }
  return { send: true };
}

// ---------- Agent Desk: every sub-agent (and every alert CHIEF sends) files a report here; CHIEF briefs you from it ----------
export const AGENTS = {
  dispatch: { name: "Dispatch agent", short: "Dispatch", icon: "🚚", does: "SmartMoving jobs, crews done, cancels and reschedules, out-of-town moves" },
  fleet: { name: "Fleet agent", short: "Fleet", icon: "🔧", does: "Truck and trailer problems, fixes, out of service, inspections, fuel cards, equipment" },
  claims: { name: "Claims & Reviews agent", short: "Claims & Reviews", icon: "⭐", does: "Claims and who did the job, customer reviews, gift-card picks" },
  crew: { name: "Crew agent", short: "Crew", icon: "👷", does: "Check-in texts sent, opened and answered; crews that need help" },
  paperwork: { name: "Paperwork agent", short: "BOL & Paperwork", icon: "✍", does: "BOL signatures on every job: late, too early or missed; BOLs left open after the move; texts to crew leads to fix them" },
  systems: { name: "Systems agent", short: "Systems", icon: "🛰", does: "Keeps CHIEF's feeds honest: BOL reader, vault maps, the other agents; tells you when something stops updating" },
};
export function agentOf(kind, title) {
  const k = String(kind || ""), t = String(title || "");
  if (/^agent-(\w+)/.test(k) && AGENTS[k.slice(6)]) return k.slice(6);
  if (/^fleet|equipment|fuel|insp|vault|pod/i.test(k) || /inspect|out of service|fuel card|equipment|trailer|truck .*fixed|fleet app/i.test(t)) return "fleet";
  if (/claim|review/i.test(k) || /claim|damage|review/i.test(t)) return "claims";
  if (/^bol/i.test(k) || /BOL signature/i.test(t)) return "paperwork";
  if (/check-in|checkin/i.test(k + " " + t) || /needs help|another truck/i.test(t)) return "crew";
  if (/job|crew|status|added|removed|moved|link/i.test(k) || /job|crew|smartmoving|out-of-town|cancel|reschedul|done|hooray/i.test(t)) return "dispatch";
  return "chief";
}
export async function deskLoad() { return (await strongStore().get("agent-desk", { type: "json" })) || { reports: [], status: {}, briefs: [] }; }
export async function deskSave(d) { const cut = Date.now() - 7 * 864e5; d.reports = (d.reports || []).filter((r) => r.at > cut).slice(0, 400); await strongStore().setJSON("agent-desk", d); }
export function fileReport(desk, agent, r) {
  const reps = (desk.reports = desk.reports || []);
  const title = String(r.title || "").slice(0, 160), text = String(r.text || "").slice(0, 1200);
  // one thing, one report: updates about the same truck/trailer or the same customer within 15 minutes are merged
  const subj = (t) => { const u = String(t).match(/\b(BOX\s*TRK(?:\s*\d{1,3})?|TRK\s*\d{1,3}|TRL\s*\d{1,3})\b/i); if (u) return u[1].toUpperCase().replace(/\s+/g, " ");
    const n = String(t).split(":").slice(-1)[0].replace(/[^\w\s&'.-]/g, " ").replace(/\s+/g, " ").trim().toLowerCase(); return n.length >= 4 && n.length <= 60 ? n : ""; };
  const k = subj(title), rank = (t) => (/fixed|✅|resolved/i.test(t) ? 3 : /⚠|problem|out of service|🚨/i.test(t) ? 2 : 1);
  const prev = k && reps.find((x) => x.agent === agent && Date.now() - x.at < 15 * 60e3 && x.subj === k);
  if (prev) {
    const lines = new Set(String(prev.text || "").split("\n").filter(Boolean)); for (const l of text.split("\n")) if (l.trim()) lines.add(l);
    prev.text = [...lines].join("\n").slice(0, 1600); prev.n = (prev.n || 1) + 1; prev.at = Date.now();
    if (rank(title) >= rank(prev.title)) prev.title = title; if (r.level === "urgent") prev.level = "urgent"; if (r.link) prev.link = r.link;
    reps.splice(reps.indexOf(prev), 1); reps.unshift(prev); return prev;
  }
  const rec = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: Date.now(), agent, level: r.level || "info", title, text, link: r.link || "", subj: k };
  reps.unshift(rec); return rec;
}
// Phone alerts, texts and Fleet App pushes call other services (ntfy, Twilio, Peter's app). When one of them is slow,
// the crew's check-in page, the equipment app or Peter's app used to wait on it and give up with an error (Netlify cuts
// a request off at about 28 seconds, Peter's app at 8), even though CHIEF had already saved the update.
// Now each outside call gets at most OUTSIDE_MS, and handlers answer right away and send alerts in the background.
export const OUTSIDE_MS = 8000;

// ntfy.sh sometimes says "too many messages" (429) or is slow. Don't drop the alert: try again a few times right away,
// and if it still won't take it, keep it and the 5-minute check sends it (up to 3 hours later, with "(N min ago)" in the title).
// Without NTFY_TOKEN, ntfy counts messages by internet address, and CHIEF's address is shared with other Cloudflare apps.
// With NTFY_TOKEN (an access token from an ntfy account) they count against that account instead.
const RETRY_KEY = "push-retry", RETRY_MS = 3 * 3600e3;
// change the queue without losing an alert that another request adds at the same moment
async function editRetryQueue(fn) {
  const st = strongStore();
  for (let i = 0; i < 6; i++) {
    const r = await st.getWithMetadata(RETRY_KEY, { type: "json" });
    const res = await st.setJSON(RETRY_KEY, fn((r && r.data) || []), r && r.etag ? { onlyIfMatch: r.etag } : { onlyIfNew: true });
    if (!res || res.modified !== false) return true;
  }
  return false;
}
const withNtfyToken = (h) => { const out = { ...h }; delete out.Authorization; const t = (process.env.NTFY_TOKEN || "").trim(); if (t) out.Authorization = `Bearer ${t}`; return out; };
// ntfy's own reason for a refusal, e.g. ntfy:429/42908 (42901 = too many requests at once, 42908 = the day's messages are used up)
async function ntfyStatus(r) { let code = ""; if (!r.ok) { try { code = (await r.json()).code || ""; } catch (e) {} } return `ntfy:${r.status}${code ? "/" + code : ""}`; }
export const pushOk = (s) => /:2\d\d(\(retry\))?$/.test(String(s || ""));

export async function ntfyPush(server, topic, headers, message, tries = [0, 2000, 4000, 8000, 10000]) {
  let last = "";
  for (const wait of tries) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try { const r = await fetch(`${server}/${encodeURIComponent(topic)}`, { method: "POST", headers: withNtfyToken(headers), body: message, signal: AbortSignal.timeout(OUTSIDE_MS) });
      last = await ntfyStatus(r); if (r.ok) return last + (wait ? "(retry)" : ""); if (r.status !== 429 && r.status < 500) return last; }
    catch (e) { if (e && e.name === "TimeoutError") return "ntfy:timeout(not resent)"; last = "ntfy:failed"; }
    // a slow answer (timeout) usually means ntfy DID take the alert, so sending it again made the same alert ring 2-5 times; only 429 / 5xx / no connection are resent
  }
  const { Authorization, ...plain } = headers; // the token is added again when it is sent, so it isn't stored here
  const item = { id: uid(), at: Date.now(), server, topic, headers: plain, message };
  let queued = false; try { queued = await editRetryQueue((q) => [...q, item].slice(-60)); } catch (e) {}
  return last + (queued ? "(queued)" : "(not queued)");
}
export async function retryPushes() {
  let q = []; try { q = (await strongStore().get(RETRY_KEY, { type: "json" })) || []; } catch (e) { return { left: 0 }; }
  if (!q.length) return { left: 0 };
  try { const ls = strongStore(), lk = await ls.get("push-retry-lock", { type: "json" }); if (lk && Date.now() - lk.at < 25000) return { left: q.length }; await ls.setJSON("push-retry-lock", { at: Date.now() }); } catch (e) {} // one resend at a time, so a queued alert never goes out twice
  const same = (it) => it.id || it.at + ":" + it.message, done = new Set(), cut = Date.now() - RETRY_MS; let sentN = 0, expired = 0;
  for (const it of q) { if (it.at < cut) { done.add(same(it)); expired++; continue; }
    try { const h = withNtfyToken(it.headers); const ago = Math.round((Date.now() - it.at) / 60e3); if (ago >= 1) h.Title = String(h.Title || "") + ` (${ago} min ago)`;
      const r = await fetch(`${it.server}/${encodeURIComponent(it.topic)}`, { method: "POST", headers: h, body: it.message, signal: AbortSignal.timeout(OUTSIDE_MS) });
      if (r.ok) { sentN++; done.add(same(it)); continue; }
      if (r.status === 429) break; // still refusing: the rest would be refused too, try them all next time
      if (r.status < 500) { done.add(same(it)); expired++; } // refused for good
    } catch (e) { if (e && e.name === "TimeoutError") done.add(same(it)); } }
  if (done.size) await editRetryQueue((cur) => cur.filter((it) => !done.has(same(it))));
  return { sent: sentN, dropped: expired, left: q.length - done.size };
}
export function inBackground(context, work) {
  const p = Promise.resolve().then(work).catch((e) => console.log("CHIEF background alert failed", String((e && e.message) || e)));
  if (context && typeof context.waitUntil === "function") { context.waitUntil(p); return null; }
  return p; // no background support: the caller awaits it as before
}
// Which alerts ring your phone. The rest still land on the Alerts page and the Agent Desk, and come to you in the hourly brief.
//   ring: job status changes, a crew asking for help / another truck, new claims, crews not inspected (from their out-by time),
//         crews not en route, a finished job with BOL signatures missing, the briefs themselves, the test alert
// ===== Alert categories & your settings (Settings › Notifications & alerts) =====
// mode per category: "ring" = phone alert now · "quiet" = Alerts page + hourly brief only · "off" = Alerts page only
export const ALERT_CATS = [
  ["job", "Crew left & crew done", "A crew heads out (en route) and a crew is done", "ring"],
  ["eta", "Crew ETA texts to customers", "The on-the-way text with the ETA (and the arrived text) SmartMoving sends the customer when the crew taps En Route", "ring"],
  ["jobother", "Job changes", "Jobs cancelled, rescheduled, added or removed, and crew or truck changes", "quiet"],
  ["jobstep", "Job steps in between", "Arrived, loading and unloading (so you don't get unloading and then done for the same job)", "off"],
  ["help", "Crew needs help", "A crew asking for help or another truck in a check-in", "ring"],
  ["checkin", "Crew check-in replies", "A crew answered your check-in text (on track, over the estimate, finish time)", "ring"],
  ["claim", "New claims", "A new damage claim comes in", "ring"],
  ["insp", "Crews not inspected / not en route", "Ready-to-send texts for crews that haven't inspected (Firehouse 6:30 AM, LLC 7:30 AM on) or left yet", "ring"],
  ["boldone", "Finished job missing BOL signatures", "A move is done but signatures are still missing", "ring"],
  ["bol", "Late or early BOL signatures", "Signatures done at the wrong time while the move is still going", "quiet"],
  ["texts", "Other ready-to-send texts", "Thank-you texts, tomorrow's reminders, BOL fix-it texts", "quiet"],
  ["fleet", "Fleet App updates", "Claims, crew requests and overdue equipment from the Fleet App (inspections don't alert; see Inspections)", "quiet"],
  ["oos", "Truck or trailer out of service", "A unit is marked out of service", "ring"],
  ["mine", "Your reminders & calendar", "Your call reminders, daily duties, events and emails to send", "ring"],
  ["confirm", "Customer confirmations", "A customer confirms their move", "quiet"],
  ["reviews", "Reviews", "New customer reviews (low ones and 5-stars)", "quiet"],
  ["vault", "Vault & POD moves", "Storage changes from the warehouse sheets", "quiet"],
  ["equip", "Equipment", "Equipment overdue or needing repair", "quiet"],
  ["templates", "SmartMoving template & schedule changes", "Dispatch schedule templates, the template for each day, the crew rows on the coming days' schedule, and email/text, document (BOL), sales and crew note templates", "ring"],
  ["live", "Office computer stopped feeding CHIEF", "CHIEF Live stopped sending SmartMoving updates (computer off or asleep, Chrome closed) or SmartMoving signed out", "ring"],
  ["brief", "Morning & end-of-day briefs", "The morning brief and the end-of-day brief", "ring"],
  ["hourly", "Hourly briefs", "The hourly roundup of what came in", "quiet"],
  ["other", "Everything else", "Anything not listed above", "quiet"],
];
export function alertCat(kind, title) {
  const k = String(kind || ""), t = String(title || "");
  if (/test alert|^Tap to text/i.test(t)) return "always";
  if (k === "live") return "live";
  if (/out of service/i.test(t)) return "oos";
  if (k === "brief") return /hourly/i.test(t) ? "hourly" : "brief";
  if (k === "claim") return "claim";
  if (k === "bol-done") return "boldone";
  if (k === "bol") return "bol";
  if (k === "jobstep") return "jobstep";
  if (k === "jobother") return "jobother";
  if (k === "templates") return "templates";
  if (k === "eta") return "eta";
  if (/needs help|another truck|extra truck|⚠ Check-in|🚨/i.test(t)) return "help";
  if (/^Check-in:/i.test(t) || k === "checkin") return "checkin";
  if (/^(Reminder|Daily duty|Coming up|Tomorrow -|Time to send an email)\b/i.test(t)) return "mine";
  if ((k === "agent-fleet" && /not inspected/i.test(t)) || (k === "agent-dispatch" && /not en route/i.test(t))) return "insp";
  if (/^agent-/.test(k) && /ready for your OK/i.test(t)) return "texts";
  // cancels, reschedules, off the board, job changes and out-of-town crew updates: logged quietly, not "crew left / done"
  if (/cancelled|rescheduled|off SmartMoving's board|SmartMoving job changes|out-of-town crew update/i.test(t)) return "jobother";
  if (k === "job" || k === "status" || /out-of-town/i.test(t) || (!k && /\b(en route|arrived|loading|unloading|is done|done with|finished|job status|job update)\b/i.test(t))) return "job";
  if (/^fleet/.test(k) || k === "agent-fleet") return "fleet";
  if (k === "review" || /review/i.test(t)) return "reviews";
  if (k === "vault" || k === "pod") return "vault";
  if (k === "equipment" || /^Equipment/i.test(t)) return "equip";
  if (/confirm/i.test(t)) return "confirm";
  return "other";
}
let prefsCache = null;
export async function alertPrefs(fresh) {
  if (!fresh && prefsCache && Date.now() - prefsCache.at < 60e3) return prefsCache.v;
  let v = {}; try { v = (await strongStore().get("alert-prefs", { type: "json" })) || {}; } catch (e) {}
  prefsCache = { at: Date.now(), v }; return v;
}
export async function saveAlertPrefs(p) { const ok = new Set(["ring", "quiet", "off"]), keys = new Set(ALERT_CATS.map((c) => c[0])), out = {};
  for (const [k, v] of Object.entries(p || {})) if (keys.has(k) && ok.has(v)) out[k] = v;
  await strongStore().setJSON("alert-prefs", out); prefsCache = { at: Date.now(), v: out }; return out; }
export function alertMode(kind, title, prefs = {}) {
  if (process.env.ALERTS_RING_ALL === "1") return "ring";
  const c = alertCat(kind, title); if (c === "always") return "ring";
  const def = (ALERT_CATS.find((x) => x[0] === c) || [, , , "quiet"])[3];
  return prefs[c] || def;
}
export function ringsPhone(kind, title, prefs) { return alertMode(kind, title, prefs) === "ring"; }
export async function notify({ title, message, callName, callPhone, click, clickLabel, kind, once }) {
  let prefs = {}; try { prefs = await alertPrefs(); } catch (e) {}
  const mode = alertMode(kind, title, prefs), sent = [], ring = mode === "ring";
  try {
    const c = await claimAlert(title, message, once);
    if (!c.send) return ["duplicate-skipped"];
    if (c.keep) { // only the new lines of a combined alert
      const other = String(message).split("\n").filter((l) => !/#\d{5,8}-\d+/.test(l));
      message = [...c.keep.map((l) => (c.keep.length > 1 ? "• " : "") + l), ...other.filter((l) => l.trim() && !/^[•\-]/.test(l.trim()))].join("\n");
      if (/^\D*\d+\s+job updates/i.test(title)) title = c.keep.length > 1 ? String(title).replace(/\d+(\s+job updates)/i, c.keep.length + "$1") : "Job update";
      else title = String(title).replace(/^(\D*)\d+(\s+\D)/, (m0, a, b) => a + c.keep.length + b);
    }
  } catch (e) {}
  const site = process.env.URL || "";
  const topic = process.env.NTFY_TOPIC;
  if (topic && ring) {
    const server = (process.env.NTFY_SERVER || "https://ntfy.sh").replace(/\/$/, "");
    const headers = { Title: asciiHeader(title), Priority: "high", Tags: "bell" };
    const actions = [];
    if (callPhone) actions.push(`view, Call ${asciiHeader(callName || "")}, tel:${callPhone.replace(/[^\d+]/g, "")}`);
    if (click) { actions.push(`view, ${asciiHeader(clickLabel || "Open")}, ${click}`); headers.Click = click; }
    else if (site) { actions.push(`view, Open CHIEF, ${site}`); headers.Click = site; }
    if (actions.length) headers.Actions = actions.join("; ");
    sent.push(await ntfyPush(server, topic, headers, message));
  }
  // keep a copy of every alert so CHIEF's Alerts page (🔔) can list them
  const at = Date.now(); let entry = null;
  try { entry = await logAlert({ title, message, click: click || "", at, kind: kind || "", ok: ring ? sent.some(pushOk) : true, quiet: !ring, off: mode === "off", cat: alertCat(kind, title), sent: sent.join(",") }); } catch (e) {}
  // every alert is also filed on the Agent Desk under the agent that covers it (briefs and agent findings file themselves)
  if (!/^(brief|agent-)/.test(String(kind || ""))) { try { const d = await deskLoad(); if (mode !== "off") fileReport(d, agentOf(kind, title), { level: ring ? "sent" : "quiet", title, text: message, link: click || "" }); await deskSave(d); } catch (e) {} }
  // job changes already reach the Fleet App as jobs.changed, so their phone alert isn't pushed again as an alert
  // alerts that came from the Fleet App are not sent back to it (that echo was a second alert on your phone)
  // Julian 12/24: stop the fleet alerts — CHIEF no longer copies its alerts into the Fleet App (that made the Fleet App ring your phone a second time)
  if (process.env.FLEET_ALERT_COPY === "1" && forFleet(title) && kind !== "job" && kind !== "claim" && !String(kind || "").startsWith("fleet")) { try { await fleetPush("alert", { alert: { id: entry ? entry.id : at.toString(36), at: new Date(at).toISOString(), title, message, link: click || "" } }); } catch (e) {} }
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok, TWILIO_FROM: from, ALERT_PHONE: to } = process.env;
  if (ring && sid && tok && from && to) {
    for (const num of to.split(",").map((s) => s.trim()).filter(Boolean)) {
      const body = new URLSearchParams({ To: num, From: from, Body: `${title}: ${message}`.slice(0, 600) });
      try {
        const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
          method: "POST",
          headers: { Authorization: "Basic " + Buffer.from(`${sid}:${tok}`).toString("base64"), "content-type": "application/x-www-form-urlencoded" },
          body, signal: AbortSignal.timeout(OUTSIDE_MS),
        });
        sent.push(`sms:${r.status}`);
      } catch (e) { sent.push(`sms:${e && e.name === "TimeoutError" ? "timeout" : "failed"}`); }
    }
  }
  return sent;
}
// alerts meant only for Julian's phone (texts to send from it, tests) don't go to the Fleet App
export const forFleet = (title) => !/^(tap to text|.*chief test alert)/i.test(String(title || "").replace(/^[^A-Za-z]+/, ""));
export async function logAlert(a) {
  let st; try { st = getStore({ name: "chief", consistency: "strong" }); } catch (e) { st = getStore("chief"); }
  const list = (await st.get("alert-log", { type: "json" })) || [];
  const entry = { id: a.at.toString(36) + Math.random().toString(36).slice(2, 6), title: String(a.title || "").slice(0, 160), message: String(a.message || "").slice(0, 1200), click: String(a.click || "").slice(0, 300), at: a.at, quiet: !!a.quiet, off: !!a.off, cat: String(a.cat || "").slice(0, 12), sent: String(a.sent || "").slice(0, 60), kind: String(a.kind || ""), ok: !!a.ok };
  list.push(entry);
  await st.setJSON("alert-log", list.slice(-300));
  return entry;
}
export async function alertLog() { let st; try { st = getStore({ name: "chief", consistency: "strong" }); } catch (e) { st = getStore("chief"); } return (await st.get("alert-log", { type: "json" })) || []; }
const asciiHeader = (s) => String(s || "").replace(/[^\x20-\x7E]/g, "").slice(0, 120);

/* ---------- briefing text (used by /api/v1/briefing and Siri Shortcuts) ---------- */
export function briefingText(state, now = new Date()) {
  const today = dateToLocal(now).slice(0, 10);
  const s = state.settings || {};
  const nowLocal = dateToLocal(now);
  const events = state.events.filter((e) => (e.start || "").slice(0, 10) === today && e.start >= nowLocal).sort((a, b) => a.start.localeCompare(b.start));
  const rems = state.reminders.filter((r) => !r.done && r.due && r.due.slice(0, 10) <= today).sort((a, b) => a.due.localeCompare(b.due));
  const duties = state.duties.filter((d) => d.lastDone !== today);
  const emails = state.emails.filter((e) => e.status !== "sent");
  const hour = Number(nowLocal.slice(11, 13));
  const parts = [`Good ${hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}, ${s.address || "Sir"}.`];
  parts.push(events.length ? `Still on today's schedule: ${events.map((e) => `${e.title} at ${fmtTime(e.start)}${e.owner ? ` (${e.owner})` : ""}`).join("; ")}.` : "Nothing else on today's schedule.");
  if (rems.length) parts.push(`Reminders: ${rems.map((r) => `${r.text} at ${fmtTime(r.due)}`).join("; ")}.`);
  if (duties.length) parts.push(`${duties.length} daily dut${duties.length > 1 ? "ies" : "y"} open: ${duties.map((d) => d.text).join("; ")}.`);
  if (emails.length) parts.push(`${emails.length} email${emails.length > 1 ? "s" : ""} waiting to send.`);
  return parts.join(" ");
}

/* ---------- Firehouse equipment app (Google Apps Script status feed) ---------- */
// EQUIPMENT_STATUS_URL = the equipment app's web app address (…/exec). CHIEF adds ?api=status itself.
let equipCache = { at: 0, data: null };
// Google sometimes stalls on the equipment app (about 1 request in 13 hangs for 30+ seconds), which made
// Netlify give up with a 504. So: give Google 6.5 seconds, try once more (3 seconds), and if it's still stuck, hand back the
// last good answer (marked stale) instead of an error. The last good answer is also kept in Blobs, so a fresh
// function instance can still show equipment while Google is slow.
async function equipFetchOnce(url, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { redirect: "follow", headers: { accept: "application/json" }, signal: ac.signal }); }
  finally { clearTimeout(timer); }
}
async function equipStale(why) {
  let last = equipCache.data ? { at: equipCache.at, data: equipCache.data } : null;
  if (!last) { try { last = await getJSON("equip-last", null); } catch (e) {} }
  if (last && last.data) return { ...last.data, stale: true, staleSince: new Date(last.at).toISOString(), staleWhy: why };
  return null;
}
export async function fetchEquipment({ maxAgeMs = 60000, allowStale = true } = {}) {
  const base = (process.env.EQUIPMENT_STATUS_URL || "").trim();
  if (!base) { const e = new Error("Add EQUIPMENT_STATUS_URL in Netlify (your equipment app's …/exec address)."); e.code = "not_configured"; throw e; }
  if (equipCache.data && Date.now() - equipCache.at < maxAgeMs) return equipCache.data;
  const u = new URL(base); u.searchParams.set("api", "status");
  let r, text, lastErr;
  for (const ms of [6500, 3000]) {
    try { r = await equipFetchOnce(u.toString(), ms); text = await r.text(); if (r.status < 500) break; lastErr = new Error("Equipment app error " + r.status); }
    catch (e) { lastErr = e; r = null; }
  }
  if (!r || r.status >= 500) {
    const why = lastErr && lastErr.name === "AbortError" ? "Google was slow to answer" : String((lastErr && lastErr.message) || "no answer");
    const old = allowStale ? await equipStale(why) : null;
    if (old) return old;
    const err = new Error("The equipment app is slow to answer right now (Google). It will try again in a minute."); err.code = "timeout"; throw err;
  }
  let data; try { data = JSON.parse(text); } catch (e) {
    const err = new Error(/<html/i.test(text) ? "The equipment app answered with a web page instead of data. In Apps Script, deploy it with “Who has access: Anyone”, and use the …/exec address." : "The equipment app's answer wasn't readable.");
    err.code = "bad_response"; throw err;
  }
  if (!r.ok) { const err = new Error("Equipment app error " + r.status); err.code = "upstream"; throw err; }
  data.checkedOut = Array.isArray(data.checkedOut) ? data.checkedOut : null; // null = older app version without the full list
  data.appUrl = u.origin + u.pathname; // the app itself, for CHIEF's "Open app" buttons
  equipCache = { at: Date.now(), data };
  try { await setJSON("equip-last", equipCache); } catch (e) {}
  return data;
}
/* Equipment check in/out alerts: a snapshot of who has what, compared run to run (every 5 minutes). */
export function equipSnap(eq) {
  const held = {}, broken = {};
  const qtyOf = (name) => { const m = String(name || "").match(/\s*[×x]\s*(\d+)\s*$/); return m ? +m[1] : 1; };
  const baseOf = (name) => String(name || "").replace(/\s*[×x]\s*\d+\s*$/, "").trim();
  for (const o of (Array.isArray(eq.checkedOut) ? eq.checkedOut : [])) {
    const item = baseOf(o.name), who = String(o.with || "").trim();
    const k = item.toLowerCase() + "|" + who.toLowerCase();
    const h = held[k] || (held[k] = { item, who, truck: o.truck || "", n: 0 });
    h.n += qtyOf(o.name); if (o.truck) h.truck = o.truck;
  }
  for (const r of (eq.needsRepair || [])) { const item = baseOf(r.name); broken[item.toLowerCase()] = { item, n: qtyOf(r.name), note: r.note || "" }; }
  return { full: Array.isArray(eq.checkedOut), out: Number(eq.out) || 0, held, broken };
}
export function equipChanges(prev, cur) {
  const lines = []; let outs = 0, ins = 0, dmg = 0;
  const q = (n) => (n > 1 ? " ×" + n : "");
  if (prev.full && cur.full) {
    for (const [k, h] of Object.entries(cur.held)) {
      const d = h.n - ((prev.held[k] || {}).n || 0);
      if (d > 0) { outs++; lines.push(`${/fuel card/i.test(h.item) ? "⛽" : "📤"} Out: ${h.item}${q(d)} — ${h.who || "?"}${h.truck ? " (" + h.truck + ")" : ""}`); }
    }
    for (const [k, h] of Object.entries(prev.held)) {
      const d = h.n - ((cur.held[k] || {}).n || 0);
      if (d > 0) { ins++; lines.push(/fuel card/i.test(h.item) ? `🔴 ${h.item} back in the red box — returned by ${h.who || "?"}${h.truck ? " (" + h.truck + ")" : ""}` : `📥 Back: ${h.item}${q(d)} — was with ${h.who || "?"}`); }
    }
  } else if (cur.out !== prev.out) {
    const d = cur.out - prev.out;
    if (d > 0) outs++; else ins++;
    lines.push(d > 0 ? `📤 ${d} more checked out (${cur.out} out now)` : `📥 ${-d} checked back in (${cur.out} out now)`);
  }
  for (const [k, b] of Object.entries(cur.broken)) {
    const d = b.n - ((prev.broken[k] || {}).n || 0);
    if (d > 0) { dmg++; lines.push(`⚠️ Damaged: ${b.item}${q(d)}${b.note ? " — " + b.note : ""}`); }
  }
  for (const [k, b] of Object.entries(prev.broken)) if (!cur.broken[k]) lines.push(`🔧 Fixed: ${b.item}`);
  const title = dmg ? "Equipment: damage reported" : outs && ins ? "Equipment checked out & in" : outs ? "Equipment checked out" : "Equipment checked in";
  return lines.length ? { title, message: lines.slice(0, 12).join("\n") + (lines.length > 12 ? `\n+${lines.length - 12} more` : "") } : null;
}
export function equipmentLine(eq) {
  if (!eq) return "";
  const parts = [`Equipment: ${eq.available ?? "?"} of ${eq.total ?? "?"} available, ${eq.out ?? 0} out`];
  if (eq.overdue && eq.overdue.length) parts.push(`${eq.overdue.length} overdue (${eq.overdue.slice(0, 3).map(o => `${o.name} with ${o.with}, ${o.days} days`).join("; ")})`);
  if (eq.needsRepair && eq.needsRepair.length) parts.push(`${eq.needsRepair.length} need repair`);
  return parts.join(", ") + ".";
}

/* ---------- Firehouse Fleet App (Peter's app, on Supabase) ---------- */
// FLEET_URL (optional, defaults to the fleet app), FLEET_ANON = public key (eyJ…), FLEET_KEY = API key (fk_…).
// The keys stay here on the server; the CHIEF page only talks to /api/fleet.
let fleetCache = { at: 0, what: "", data: null };
export async function fetchFleet(what = "status", extra = {}, { maxAgeMs = 60000 } = {}) {
  const base = (process.env.FLEET_URL || "https://qoyzbapraaeyngdoptbv.supabase.co").replace(/\/+$/, "");
  const anon = (process.env.FLEET_ANON || "").trim(), key = (process.env.FLEET_KEY || "").trim();
  if (!anon || !key) { const e = new Error("Add FLEET_ANON (public key) and FLEET_KEY (fk_ API key) from Peter in Netlify, then redeploy."); e.code = "not_configured"; throw e; }
  const cacheKey = what + JSON.stringify(extra);
  if (fleetCache.data && fleetCache.what === cacheKey && Date.now() - fleetCache.at < maxAgeMs) return fleetCache.data;
  const r = await fetch(`${base}/rest/v1/rpc/fleet_api`, {
    method: "POST",
    headers: { apikey: anon, Authorization: `Bearer ${anon}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p: { key, what, ...extra } }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.message || `Fleet app error ${r.status}`); e.code = "upstream"; throw e; }
  fleetCache = { at: Date.now(), what: cacheKey, data };
  return data;
}
// Alerts the fleet app pushed to /api/fleet-webhook (newest first, last 200)
export async function fleetEvents() { return (await getJSON("fleet-events", [])) || []; }
export async function saveFleetEvent(ev) {
  const list = await fleetEvents();
  list.unshift(ev);
  await setJSON("fleet-events", list.slice(0, 200));
}

/* ---------- Job changes: phone alerts, Peter's change feed and push ---------- */
// What changed on today's and tomorrow's jobs between two saves: new or removed jobs, status, trucks, leads and crew.
const pInit = (n) => { const w = String(n || "").replace(/^[\s*]+/, "").replace(/\(.*?\)/g, " ").trim().split(/\s+/).filter(Boolean); const pre = /^(A&H|AMG|STJ|JNM)$/i.test(w[0] || "") ? w.shift().toUpperCase() : ""; return pre + ":" + w.map((x) => (x[0] || "").toLowerCase()).join(""); };
const trucksOf = (j) => [[j.truck, j.lead], [j.truck2, j.lead2], ...(Array.isArray(j.more) ? j.more.map((m) => [m && m.truck, m && m.lead]) : [])].filter(([t, l]) => t || l);
const leadFirst = (l) => String(l || "").replace(/^[\s*]+/, "").replace(/^(A&H|AMG|STJ|JNM)\s+/i, "").trim().split(/\s+/)[0] || "";
const crewLine = (j) => trucksOf(j).map(([t, l]) => [t, String(l || "").split(" ")[0]].filter(Boolean).join(" ")).join(" & ") + ((j.movers || []).length ? " · " + j.movers.join(", ") : "");
const crewKey = (j) => trucksOf(j).map(([t, l]) => String(t || "").toUpperCase().replace(/\s+/g, " ") + "/" + String(l || "").split(" ")[0].toLowerCase()).sort().join("&") + "|" + (j.movers || []).map(pInit).sort().join(",");
export function jobChanges(before, after) {
  const today = dateToLocal(new Date()).slice(0, 10), tm = dateToLocal(new Date(Date.now() + 864e5)).slice(0, 10);
  const days = new Set([today, tm]), dayName = (d) => (d === today ? "today" : d === tm ? "tomorrow" : d || "no date");
  const real = (j) => j && (j.customer || j.smNum);
  // only each job's current row counts (leftover copies from older SmartMoving reads would alert old crews and repeat steps)
  const prev = currentJobRows((before.jobs || []).filter(real)), A = new Map(prev.map((j) => [j.id, j])), out = [], t = new Date().toISOString();
  const kT = (j) => String(j.smNum || "").trim() + "|" + (j.date || "") + "|" + String(j.truck || "").toUpperCase().replace(/\s+/g, " ").trim(), kS = (j) => String(j.smNum || "").trim() + "|" + (j.date || "");
  const who = (j) => (j.customer || "Job") + (j.smNum ? " #" + j.smNum : "");
  const nowRows = currentJobRows((after.jobs || []).filter(real)), nowSm = new Set(nowRows.filter((j) => j.smNum).map((j) => String(j.smNum).trim()));
  for (const j of nowRows) {
    // the same job (same number, day and truck) under a newer row id is the same job, not "added"
    let o = A.get(j.id); if (!o && j.smNum) o = prev.find((x) => A.has(x.id) && kT(x) === kT(j)) || prev.find((x) => A.has(x.id) && kS(x) === kS(j));
    if (o) A.delete(o.id);
    const inNow = days.has(j.date), inBefore = o && days.has(o.date);
    if (!inNow && !inBefore) continue;
    const base = { t, id: j.id, smNum: j.smNum || "", customer: j.customer || "", date: j.date || "", by: changedBy(j) };
    if (!o || (!inBefore && inNow)) { out.push({ ...base, kind: "added", text: `🆕 ${who(j)} added for ${dayName(j.date)}${crewLine(j) ? " · " + crewLine(j) : ""}` }); continue; }
    if (inBefore && !inNow) { out.push({ ...base, kind: "removed", from: o.date, text: `📅 ${who(j)} is off ${dayName(o.date)}${j.date ? " (now " + j.date + ")" : ""}` }); continue; }
    if (o.date !== j.date) out.push({ ...base, kind: "moved", from: o.date, text: `📅 ${who(j)} moved from ${dayName(o.date)} to ${dayName(j.date)}` });
    if ((o.stage || "") !== (j.stage || "") && j.stage && j.stage !== "Scheduled") {
      // a finished job says who: "Noe is done with Jane Smith #150123-1 · TRL 14"
      const names = [...new Set(trucksOf(j).map(([t, l]) => leadFirst(l)).filter(Boolean))], trks = trucksOf(j).map(([t]) => t).filter(Boolean).join(" & ");
      const doneTxt = `✅ ${names.length ? names.join(" & ") + (names.length > 1 ? " are" : " is") : (trks || "The crew") + " is"} done with ${who(j)}${trks && names.length ? " · " + trks : ""}`;
      out.push({ ...base, kind: "status", status: j.stage, was: o.stage || "", lead: names.join(" & "), text: j.stage === "Done" ? doneTxt : `🚚 ${who(j)}: ${j.smStatus ? String(j.smStatus) : j.stage}${j.lead ? " · " + [j.truck, String(j.lead).split(" ")[0]].filter(Boolean).join(" ") : ""}` });
    }
    // the crew tapped En Route and SmartMoving texted the customer their ETA ("will arrive in about 20 minutes")
    if (j.arrSms && j.arrSms.at && !(o.arrSms && o.arrSms.at === j.arrSms.at)) { const names = [...new Set(trucksOf(j).map(([t, l]) => leadFirst(l)).filter(Boolean))].join(" & ") || "The crew", trks = trucksOf(j).map(([t]) => t).filter(Boolean).join(" & ");
      out.push({ ...base, kind: "eta", lead: names, eta: j.arrSms.eta || "", text: `📱 ${names} texted ${j.customer || "the customer"}${j.smNum ? " #" + j.smNum : ""} at ${j.arrSms.at}: on the way${j.arrSms.min != null ? `, about ${j.arrSms.min} min` : ""}${j.arrSms.eta ? ` (ETA ${j.arrSms.eta})` : ""}${trks ? " · " + trks : ""}` }); }
    if (j.hereSms && j.hereSms.at && !(o.hereSms && o.hereSms.at === j.hereSms.at)) { const names = [...new Set(trucksOf(j).map(([t, l]) => leadFirst(l)).filter(Boolean))].join(" & ") || "The crew";
      out.push({ ...base, kind: "eta", lead: names, here: true, text: `📍 ${names} texted ${j.customer || "the customer"}${j.smNum ? " #" + j.smNum : ""} at ${j.hereSms.at}: crew has arrived` }); }
    if (crewKey(o) !== crewKey(j)) out.push({ ...base, kind: "crew", crew: crewLine(j), was: crewLine(o), text: `👥 ${who(j)} crew: ${crewLine(j) || "none"}` });
  }
  for (const o of A.values()) if (days.has(o.date) && !(o.smNum && nowSm.has(String(o.smNum).trim()))) out.push({ t, id: o.id, smNum: o.smNum || "", customer: o.customer || "", date: "", kind: "removed", from: o.date, text: `🗑 ${who(o)} removed from ${dayName(o.date)}` });
  return out;
}
export async function jobChangeFeed() { return (await getJSON("job-changes", [])) || []; }
// A save can be cut off (Cloudflare's CPU limit) after the job's status is stored but before its alert goes out.
// The 5-minute check calls this: any of today's jobs whose current status was never announced is announced then.
// Waits 2 minutes so it never races the save itself; skips statuses older than 6 hours.
export function missedStatusChanges(state, seen = {}, nowMs = Date.now()) {
  const today = dateToLocal(new Date(nowMs)).slice(0, 10), before = [], after = [];
  for (const j of currentJobRows((state.jobs || []).filter((x) => x && x.date === today && (x.customer || x.smNum) && !x.smCancelled))) {
    if (!j.stage || j.stage === "Scheduled") continue;
    const step = [...(j.track || [])].reverse().find((x) => x && x.s === j.stage), age = step && step.t ? nowMs - step.t : -1;
    if (age < 2 * 60e3 || age > 6 * 36e5) continue;
    if (seen[[j.date, j.smNum || j.id, "status", String(j.stage).toLowerCase()].join("|")]) continue;
    const prior = (j.track || []).filter((x) => x && x.s && x.s !== j.stage).slice(-1)[0];
    after.push(j); before.push({ ...j, stage: prior ? prior.s : "Scheduled" });
  }
  return after.length ? jobChanges({ jobs: before }, { jobs: after }).filter((e) => e.kind === "status") : [];
}
export async function announceMissedStatus(state, nowMs = Date.now()) {
  const ev = missedStatusChanges(state, (await getJSON("job-alerted", {})) || {}, nowMs);
  if (ev.length) await announceJobChanges(ev, state.settings || {});
  return ev.length;
}
// The office computer can keep checking in while no job status arrives (a stale SmartMoving page). Returns the jobs
// still under way when nothing about any job's status has come in for 2 hours, or null.
export const STATUS_STALE_MS = 2 * 36e5;
export function staleStatus(state, seen = {}, nowMs = Date.now()) {
  const today = dateToLocal(new Date(nowMs)).slice(0, 10), rows = currentJobRows((state.jobs || []).filter((j) => j && j.date === today && j.smNum && !j.smCancelled));
  const open = rows.filter((j) => j.stage && !/^(Scheduled|Booked|Done)$/i.test(j.stage)); if (!open.length) return null;
  const last = Math.max((seen && seen.jobsAt) || 0, ...rows.flatMap((j) => (j.track || []).map((x) => (x && x.t) || 0)));
  return last && nowMs - last > STATUS_STALE_MS ? { last, open } : null;
}
// Phone alert (ntfy), the change feed Peter's app reads, and a push to FLEET_PUSH_URL if Peter sets one up.
export async function announceJobChanges(events, settings = {}) {
  if (!events.length) return;
  const want = (k) => (k === "status" ? settings.alertJobStatus !== false : k === "crew" ? settings.alertJobCrew !== false : settings.alertJobs !== false);
  try { const feed = await jobChangeFeed(); await setJSON("job-changes", [...events.slice().reverse(), ...feed].slice(0, 300)); } catch (e) {}
  // in-between steps (arrived, loading, unloading) don't ring on their own: one alert when the crew leaves, one when they're done
  // each job status rings once: the same job + same status (or the same ETA text / crew change) is never alerted twice, even if it flips back and forth
  let seen = {}; try { seen = (await getJSON("job-alerted", {})) || {}; } catch (e) {}
  const now = Date.now(), cut = now - 2 * 864e5; for (const k of Object.keys(seen)) if (seen[k] < cut) delete seen[k];
  const akey = (e) => [e.date, e.smNum || e.id, e.kind, e.kind === "status" ? String(e.status || "").toLowerCase() : e.kind === "eta" ? (e.here ? "here" : "eta") : e.text].join("|");
  const fresh = events.filter((e) => { const k = akey(e); if (seen[k]) return false; seen[k] = now; return true; });
  try { await setJSON("job-alerted", seen); } catch (e) {}
  const all = fresh.filter((e) => want(e.kind)), step = (e) => e.kind === "status" && /^(Arrived|Packing|Loading|Finished Loading|Unloading|At Origin|At Destination|In Transit)$/i.test(String(e.status || "").trim());
  // ring only "crew left" (en route) and "crew done"; cancels, reschedules, added jobs and crew changes are logged quietly (Julian 12/31)
  const ringy = (e) => e.kind === "status"; // every status change rings (en route, packing, done…); steps go out as "job steps"
  const etas = all.filter((e) => e.kind === "eta"), steps = all.filter(step), mine = all.filter((e) => !step(e) && e.kind !== "eta" && ringy(e)), others = all.filter((e) => !step(e) && e.kind !== "eta" && !ringy(e));
  if (others.length && process.env.NTFY_TOPIC) { try { await notify({ kind: "jobother", title: others.length === 1 ? ({ crew: "Crew change", cancelled: "Job cancelled", rescheduled: "Job rescheduled", added: "Job added", removed: "Job removed" }[others[0].kind] || "Job change") : `${others.length} job changes`, message: others.slice(0, 10).map((e) => e.text).join("\n") + (others.length > 10 ? `\n+${others.length - 10} more` : "") }); } catch (e) {} }
  if (etas.length && process.env.NTFY_TOPIC) { try { await notify({ kind: "eta", title: etas.length === 1 ? (etas[0].here ? `📍 ${etas[0].lead} arrived` : `📱 ${etas[0].lead} on the way${etas[0].eta ? " · ETA " + etas[0].eta : ""}`) : `📱 ${etas.length} customer texts`, message: etas.slice(0, 10).map((e) => e.text).join("\n") }); } catch (e) {} }
  if (steps.length && process.env.NTFY_TOPIC) { try { await notify({ kind: "jobstep", title: steps.length === 1 ? "Job step" : `${steps.length} job steps`, message: steps.slice(0, 10).map((e) => e.text).join("\n") }); } catch (e) {} }
  if (mine.length && process.env.NTFY_TOPIC) {
    const kinds = new Set(mine.map((e) => e.kind));
    const title = mine.length === 1 && mine[0].kind === "status" && mine[0].status === "Done" ? `✅ ${mine[0].lead || "Crew"} ${/&/.test(mine[0].lead || "") ? "are" : "is"} done` : mine.length === 1 ? ({ status: "Job status", crew: "Crew change", added: "New job", removed: "Job off the schedule", moved: "Job moved" }[mine[0].kind] || "Job update") : `${mine.length} job updates` + (kinds.size === 1 ? "" : "");
    // one crew done: the title already says "Philip is done", so the line under it just says which job (no repeat)
    const one = mine.length === 1 && mine[0].kind === "status" && mine[0].status === "Done" ? String(mine[0].text).replace(/^✅\s*.*?\b(is|are) done with\s*/, "") : "";
    try { await notify({ kind: "job", title, message: one ? one : mine.slice(0, 10).map((e) => e.text).join("\n") + (mine.length > 10 ? `\n+${mine.length - 10} more` : "") }); } catch (e) {}
  }
  const dates = [...new Set(events.flatMap((e) => [e.date, e.from]).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "")))].sort();
  await fleetPush("jobs.changed", { ...(dates.length === 1 ? { date: dates[0] } : {}), dates, events: events.map((e) => ({ ...e, by: e.by || "SmartMoving" })) });
}

/* ---------- CHIEF → Fleet App (read-only feed for Peter's app) ---------- */
// Peter's app uses CHIEF_FLEET_KEY (read-only, only /api/v1/fleet). The main CHIEF_API_KEY also works.
export function isFleetReader(req) {
  const key = process.env.CHIEF_FLEET_KEY;
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const q = new URL(req.url).searchParams.get("key");
  return safeEqual(req.headers.get("x-api-key"), key) || safeEqual(bearer, key) || safeEqual(q, key) || isApiClient(req);
}
// "TRK 1 / TRL 19" → ["TRK 01","TRL 19"] (same names the Fleet App uses)
export function unitCodes(s) {
  // trailers, trucks and box trucks, in the order the schedule lists them; a box truck often has no number ("BOX TRK Frankie")
  const out = [];
  String(s || "").replace(/\bBOX\s*(?:TRK|TRUCK)\b(?:\s*#?\s*0*(\d{1,3})\b)?|\b(TRK|TRL|TRUCK|TRAILER)\s*#?\s*0*(\d{1,3})\b/gi, (m0, bn, t, n) => {
    const c = t ? (/^trk|^truck/i.test(t) ? "TRK " : "TRL ") + String(n).padStart(2, "0") : "BOX TRK" + (bn ? " " + String(bn).padStart(2, "0") : "");
    if (!out.includes(c)) out.push(c);
    return m0;
  });
  return out;
}
const cityOf = (a) => { const p = String(a || "").split(",").map((x) => x.trim()).filter(Boolean); return p.length >= 2 ? p[p.length - 2].replace(/\d+/g, "").trim() || p[p.length - 1] : (p[0] || ""); };
// Today's crews and jobs, shaped for the Fleet App. No customer phone numbers or emails.
// The rows CHIEF itself shows for each job: when a job has copies from older SmartMoving board reads (old crews),
// only the copies from the newest read count, and a crew you set by hand (🔒) always wins. Used for every feed to Peter.
export function crewLockedJob(j) { const e = [...(j.log || [])].reverse().find((x) => /^(Crew (edited|removed|from SmartMoving|from Dispatch email)|Using SmartMoving's crew)/.test(x.m || "")); return !!e && /^Crew (edited|removed)/.test(e.m); }
export function currentJobRows(jobs) {
  const keep = [], g = new Map();
  for (const j of jobs || []) { if (!j || j.gone) continue; if (!j.smNum || !j.date) { keep.push(j); continue; } const k = String(j.smNum).trim() + "|" + j.date; if (!g.has(k)) g.set(k, []); g.get(k).push(j); }
  for (const a of g.values()) {
    let rows = a;
    if (a.length > 1) { const locked = a.filter(crewLockedJob);
      if (locked.length) rows = locked;
      else { const newest = Math.max(0, ...a.map((j) => +j.boardAt || 0)); if (newest) rows = a.filter((j) => newest - (+j.boardAt || 0) < 3 * 60e3); }
      const byTruck = new Map(); for (const j of rows) { const t = String(j.truck || "").toUpperCase().replace(/\s+/g, " ").trim() || j.id; const o = byTruck.get(t); if (!o || (j.updatedAt || 0) > (o.updatedAt || 0)) byTruck.set(t, j); }
      rows = [...byTruck.values()]; }
    keep.push(...rows); }
  return keep;
}
// who last changed a job's crew or trailer: the dispatcher (an edit made in CHIEF) or SmartMoving (an import)
export const dispatcherName = () => process.env.DISPATCHER_NAME || "Julian Hernandez";
export function changedBy(j) { const e = [...(j.log || [])].reverse().find((x) => /^(Crew |Using SmartMoving|Trailer )/.test(x.m || ""));
  if (!e) return "SmartMoving"; return /^(Crew (edited|removed)|Trailer from)/.test(e.m) ? (e.by || dispatcherName()) : "SmartMoving"; }
export function fleetFeed(state, day) {
  const jobs = currentJobRows((state.jobs || []).filter((j) => j.date === day)).filter((j) => j.customer || j.smNum || j.lead || j.truck);
  const crews = [];
  const crewFor = (lead, units, rec) => {
    const trailer = units.find((u) => u.startsWith("TRL")) || "", truck = units.find((u) => u.startsWith("TRK") || u.startsWith("BOX")) || "";
    let c = crews.find((x) => (lead && x.lead === lead) || (!lead && trailer && x.trailer === trailer));
    if (!c) { c = { lead: lead || "", members: [], truck: truck || null, trailer: trailer || null, crewTime: rec.crewTime || "", jobs: [] }; crews.push(c); }
    if (!c.truck && truck) c.truck = truck; if (!c.trailer && trailer) c.trailer = trailer; if (!c.crewTime && rec.crewTime) c.crewTime = rec.crewTime;
    return c;
  };
  for (const j of jobs) {
    const units = unitCodes(j.truck), units2 = unitCodes(j.truck2);
    const pairs = [{ lead: j.lead, units: j.lead2 && units.length > 1 && !units2.length ? [units[0]] : units }];
    if (j.lead2 || units2.length) pairs.push({ lead: j.lead2 || "", units: units2.length ? units2 : units.slice(1) });
    (Array.isArray(j.more) ? j.more : []).forEach((m) => { const u = unitCodes(m && m.truck); if (m && (m.lead || u.length)) pairs.push({ lead: m.lead || "", units: u }); });
    pairs.forEach((p, i) => {
      if (!p.lead && !p.units.length) return;
      const c = crewFor(p.lead, p.units, j);
      // each truck's own crew when SmartMoving lists who rides where (two-truck jobs); otherwise everyone goes with the first truck
      const own = j.truck2 && (Array.isArray(j.mv1) || Array.isArray(j.mv2)) ? (i === 0 ? j.mv1 : j.mv2) || [] : i === 0 ? j.movers || [] : [];
      own.forEach((m) => { if (m && m !== c.lead && !c.members.includes(m)) c.members.push(m); });
      if (!j.customer && !j.smNum) return;
      if (c.jobs.some((x) => x.id === j.id || (j.smNum && x.smNum === j.smNum))) return;
      const done = j.stage === "Done";
      const all = pairs.filter((q) => q.lead || q.units.length).map((q, k) => ({ trailer: q.units.find((u) => u.startsWith("TRL")) || null, truck: q.units.find((u) => u.startsWith("TRK") || u.startsWith("BOX")) || null, lead: q.lead || "", part: k + 1 }));
      c.jobs.push({
        id: j.id, smNum: j.smNum || "", customer: j.customer || "", arrive: j.arrive || j.time || "",
        checkinSentAt: (() => { const a = Array.isArray(j.ckSent) ? j.ckSent : []; const t = a.length ? a[a.length - 1].t : 0; return t ? new Date(t).toISOString() : null; })(),
        changedBy: changedBy(j), changedAt: j.edited ? new Date(j.edited).toISOString() : null,
        trucks: Math.max(all.length, +j.trucks || 1), multiTruck: Math.max(all.length, +j.trucks || 1) > 1, part: i + 1, truckList: all,
        from: cityOf(j.from), to: cityOf(j.to), status: j.stage || "Scheduled", done,
        onTheWayText: j.arrSms ? { at: j.arrSms.at || "", eta: j.arrSms.eta || "" } : null,
        arrivedText: j.hereSms ? { at: j.hereSms.at || "" } : null,
      });
    });
  }
  crews.sort((a, b) => String(a.trailer || a.truck || "~").localeCompare(String(b.trailer || b.truck || "~"), undefined, { numeric: true }));
  return { ok: true, source: "CHIEF", date: day, asOf: new Date().toISOString(), crews, jobCount: crews.reduce((n, c) => n + c.jobs.length, 0) };
}

/* ---------- Field iPads from SimpleMDM (CHIEF's iPads page and the Fleet App feed) ---------- */
// SIMPLEMDM_API_KEY = a SimpleMDM API key with read access to Devices. Only everyday fields leave this file:
// no IMEI, ICCID, UDID, MAC or IP addresses.
let ipadCache = { at: 0, data: null };
// The list Julian pasted from SimpleMDM on Dec 4 lives in CHIEF's storage, never in this code or the page: both are public.
// It is used until the API key is added. Saved with POST /api/devices.
const IPADS_KEY = "ipads-pasted";
const ipadRow = (d) => { const t = (v, n = 80) => String(v == null ? "" : v).slice(0, n); return { id: Number(d.id) || t(d.id, 20), name: t(d.name), deviceName: t(d.deviceName), model: t(d.model), os: t(d.os, 20), phone: t(d.phone, 30), serial: t(d.serial, 30), group: "Field", status: "enrolled", battery: "", capacity: null, free: null, lastSeen: "", enrolledAt: "", carrier: "", lat: null, lng: null, accuracy: null, locationAt: "" }; };
export async function saveIpadList(devices, asOf) {
  const doc = { asOf: Date.parse(asOf) ? new Date(asOf).toISOString() : new Date().toISOString(), devices: devices.slice(0, 500).map(ipadRow) };
  await strongStore().setJSON(IPADS_KEY, doc); return doc;
}
async function smGet(path, key) {
  const r = await fetch("https://a.simplemdm.com/api/v1" + path, { headers: { Authorization: "Basic " + Buffer.from(key + ":").toString("base64") } });
  if (r.status === 401) { const e = new Error("SimpleMDM didn't accept the API key."); e.code = "auth"; throw e; }
  if (!r.ok) throw new Error("SimpleMDM error " + r.status);
  return r.json();
}
async function smAll(path, key) {
  const out = []; let after = "";
  for (let i = 0; i < 20; i++) {
    const page = await smGet(`${path}${path.includes("?") ? "&" : "?"}limit=100${after ? "&starting_after=" + after : ""}`, key);
    out.push(...(page.data || []));
    if (!page.has_more || !(page.data || []).length) break;
    after = page.data[page.data.length - 1].id;
  }
  return out;
}

// "26.6.1" vs "26.10" → compare number by number
export function cmpVersion(a, b) { const x = String(a || "0").split(".").map(Number), y = String(b || "0").split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 ? 1 : -1; } return 0; }
// up to date = on the newest version any iPad of the same model in the fleet is running
export function ipadUpdateStatus(devices) {
  const best = {}; devices.forEach((d) => { const m = (d.model || "").toLowerCase(); if (d.os && (!best[m] || cmpVersion(d.os, best[m]) > 0)) best[m] = d.os; });
  const top = devices.reduce((t, d) => (d.os && cmpVersion(d.os, t) > 0 ? d.os : t), "0");
  return devices.map((d) => { const b = best[(d.model || "").toLowerCase()] || d.os;
    const needs = d.os && cmpVersion(d.os, b) < 0;
    return { ...d, update: needs ? "available" : (d.os && cmpVersion(d.os, top) < 0 ? "newest-for-model" : "up-to-date"), updateTo: needs ? b : "" }; });
}
// { ok, source: "simplemdm" | "pasted", asOf, devices: [...] }
export async function fetchIpads({ fresh = false } = {}) {
  const key = (process.env.SIMPLEMDM_API_KEY || "").trim();
  if (!key) {
    const doc = (await strongStore().get(IPADS_KEY, { type: "json" })) || { asOf: null, devices: [] };
    return { ok: true, source: "pasted", asOf: doc.asOf, note: "From the pasted list. Live once SIMPLEMDM_API_KEY is set.", devices: doc.devices };
  }
  if (ipadCache.data && Date.now() - ipadCache.at < (fresh ? 15000 : 90000)) return ipadCache.data;
  const devs = await smAll("/devices", key);
  const groups = {};
  try { (await smAll("/device_groups", key)).forEach((g) => { groups[g.id] = (g.attributes || {}).name || ""; }); } catch (e) {}
  const devices = devs.map((d) => {
    const a = d.attributes || {}, g = ((d.relationships || {}).device_group || {}).data;
    return {
      id: d.id, name: a.name || "", deviceName: a.device_name || "", model: a.model_name || "", os: a.os_version || "",
      phone: a.phone_number || "", battery: a.battery_level || "", capacity: a.device_capacity ?? null, free: a.available_device_capacity ?? null,
      lastSeen: a.last_seen_at || "", status: a.status || "", serial: a.serial_number || "", enrolledAt: a.enrolled_at || "",
      group: g ? groups[g.id] || "" : "", carrier: a.current_carrier_network || a.subscriber_carrier_network || "",
      lat: a.location_latitude != null ? +a.location_latitude : null, lng: a.location_longitude != null ? +a.location_longitude : null,
      accuracy: a.location_accuracy != null ? +a.location_accuracy : null, locationAt: a.location_updated_at || "",
    };
  });
  // update history: note each iPad whose iPadOS version changed since the last check
  let updates = [];
  try {
    const seen = (await getJSON("ipad-os", {})) || {}; updates = (await getJSON("ipad-updates", [])) || [];
    let changed = false; const now = new Date().toISOString();
    devices.forEach((d) => { const k = String(d.id); if (!d.os) return;
      if (seen[k] && seen[k] !== d.os) { updates.unshift({ id: d.id, name: d.name, model: d.model, from: seen[k], to: d.os, at: now }); changed = true; }
      if (seen[k] !== d.os) { seen[k] = d.os; changed = true; } });
    if (changed) { updates = updates.slice(0, 200); await setJSON("ipad-os", seen); await setJSON("ipad-updates", updates); }
  } catch (e) {}
  ipadCache = { at: Date.now(), data: { ok: true, source: "simplemdm", asOf: new Date().toISOString(), devices, updates: updates.slice(0, 50) } };
  return ipadCache.data;
}

/* ---------- extras for the Fleet App (Peter): customer confirmations, vault & POD locations, crew check-ins ---------- */
export function strongStore() { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } }
export async function storageMap() {
  const st = strongStore(), map = {};
  try { const { blobs } = await st.list({ prefix: "vaults/" }); for (const b of blobs) { const w = await st.get(b.key, { type: "json" }); if (w) map[b.key.slice(7)] = w; } } catch (e) {}
  const old = await getJSON("vault-map", null); if (old && old.warehouses) for (const [k, v] of Object.entries(old.warehouses)) if (!map[k]) map[k] = v;
  return map;
}
export async function custConfData() {
  const st = strongStore(), days = {};
  try { const { blobs } = await st.list({ prefix: "custconf/" }); for (const b of blobs) { const v = await st.get(b.key, { type: "json" }); if (v) days[b.key.slice(9)] = v; } } catch (e) {}
  return { days, log: (await st.get("custconf-log", { type: "json" })) || {}, prefs: (await st.get("custconf-prefs", { type: "json" })) || {} };
}
const FOLLOW = { text: "texted", call: "called", email: "emailed", vm: "left voicemail", noanswer: "no answer", confirmed: "confirmed by office", issue: "needs attention" };
export function confForJob(conf, j) {
  const rows = ((conf.days[j.date] || {}).rows) || []; if (!rows.length) return null;
  const n = String(j.smNum || "").trim(), base = n.split("-")[0];
  let r = (n && rows.find((x) => x.num === n)) || (base && rows.find((x) => String(x.num).split("-")[0] === base));
  if (!r && j.customer) { const c = String(j.customer).toLowerCase().replace(/\s+/g, " ").trim(); r = rows.find((x) => String(x.name).toLowerCase().replace(/\s+/g, " ").trim() === c); }
  if (!r) return null;
  const L = conf.log[r.num];
  const P = (conf.prefs || {})[(String(r.href || "").match(/[0-9a-f]{8}-[0-9a-f-]{27}/i) || [""])[0]];
  return { confirmed: r.status === "Confirmed", status: r.status, jobNum: r.num, prefers: P && P.pref ? P.pref : null, prefersNote: P ? P.line || "" : "", followUp: L ? FOLLOW[L.how] || L.how : null, followUpAt: L ? new Date(L.at).toISOString() : null, checkedAt: new Date((conf.days[j.date] || {}).at || Date.now()).toISOString() };
}
export const isStorageJob = (j) => /vault|storage|inbound|outbound|warehouse|\bwhs\b|access|\bpods?\b|portable/i.test([j.type, j.size, j.notes, j.title, j.kind].join(" "));
export function podWhere(v) { const l = String(v.loc || "").trim(); if (/^(wb|whb|whs ?b|warehouse b)$/i.test(l)) return "WHS B"; if (/^(wa|wha|whs ?a?|warehouse a)$/i.test(l)) return "WHS"; return l ? "customer: " + l.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : ""; }
export function storageForJob(map, j) {
  if (!j || !j.customer) return [];
  const w = String(j.customer).toUpperCase().replace(/[^A-Z\s'-]/g, " ").split(/\s+/).filter(Boolean); if (!w.length) return [];
  const last = w[w.length - 1], fi = w[0][0], st = isStorageJob(j), out = [];
  const vKey = (l) => { const p = String(l || "").toUpperCase().replace(/\(.*?\)/g, " ").split(/[.\s]+/).filter(Boolean); return p[0] && p[0].length === 1 ? { i: p[0], last: p[1] || "" } : { i: "", last: p[0] || "" }; };
  for (const [wh, d] of Object.entries(map)) for (const v of d.vaults || []) {
    if (/^\s*empty\s*$/i.test(v.label)) continue;
    if (v.kind === "pod") { const pw = String(v.label).toUpperCase().replace(/[^A-Z\s'-]/g, " ").split(/\s+/).filter(Boolean);
      if ((v.job && String(j.smNum || "").split("-")[0] === v.job) || (pw.includes(last) && (pw.includes(w[0]) || st))) out.push({ kind: "pod", pod: v.spot, where: podWhere(v), customer: v.label, label: v.label, jobNum: v.job || String(j.smNum || ""), job: v.job || "", since: v.since || "", note: v.note || "" });
      continue; }
    const k = vKey(v.label); if (k.last !== last) continue;
    if (k.i ? k.i === fi : st) out.push({ kind: "vault", warehouse: wh, customer: v.label, label: v.label, jobNum: String(j.smNum || ""), row: v.row || "", spot: v.spot || "", level: v.level || "" });
  }
  return out;
}
const CK_LABEL = { ontrack: "On track", over: "Going over", truck: "Needs another truck", help: "Needs help" };
export function checkinsOf(j) { return (j.checkins || []).slice(-5).map((c) => ({ at: new Date(c.t).toISOString(), status: c.status, statusText: CK_LABEL[c.status] || c.status, overBy: c.overBy || "", doneBy: c.doneBy || "", needsTruck: !!c.extraTruck, needsHelp: !!c.help, need: c.need || "", note: c.note || "", from: c.who || "" })); }
// Sends one event to Peter's Fleet App push URL (FLEET_PUSH_URL), signed like jobs.changed
export async function fleetPush(type, data) {
  const push = (process.env.FLEET_PUSH_URL || "").trim(); if (!push) return;
  const body = JSON.stringify({ source: "CHIEF", type, at: new Date().toISOString(), ...data });
  const headers = { "content-type": "application/json" };
  // x-chief-signature = HMAC-SHA256 of the raw body, hex, with Peter's signing secret (FLEET_PUSH_SECRET)
  const secret = process.env.FLEET_PUSH_SECRET || process.env.FLEET_WEBHOOK_SECRET; if (secret) headers["x-chief-signature"] = crypto.createHmac("sha256", secret).update(body).digest("hex");
  if (process.env.FLEET_ANON) { headers.apikey = process.env.FLEET_ANON; headers.authorization = "Bearer " + process.env.FLEET_ANON; }
  try { const r = await fetch(push, { method: "POST", headers, body, signal: AbortSignal.timeout(OUTSIDE_MS) }); return { status: r.status, body: (await r.text().catch(() => "")).slice(0, 300) }; } catch (e) { return { status: 0, body: String(e.message || e) }; }
}

/* ---------- Claims (SmartMoving + Peter's Fleet App) ---------- */
export async function claimsData() {
  const st = strongStore();
  const sm = (await st.get("claims-sm", { type: "json" })) || { at: 0, claims: [] };
  const details = (await st.get("claims-detail", { type: "json" })) || {};
  try { const { blobs } = await st.list({ prefix: "claims-detail/" }); const cut = Date.now() - 90 * 864e5;
    for (const b of blobs) { const v = await st.get(b.key, { type: "json" }); if (!v) continue; if ((v.t || 0) < cut) { try { await st.delete(b.key); } catch (e) {} continue; } details[b.key.slice(14)] = v; } } catch (e) {}
  // Peter's app: claim events pushed to CHIEF's fleet webhook, and its fleet_api "claims" if it has one
  let fleet = [];
  // newest first; a claim sent again ("claim.updated") replaces the older copy
  try { const seen = new Set(); fleet = (await fleetEvents()).filter((e) => /claim/i.test(e.event || "") || /claim/i.test((e.data && e.data.type) || "")).map((e) => ({ id: (e.data && e.data.id) || e.id, at: e.sentAt || e.receivedAt, ...(e.data || {}) })).filter((c) => { const k = String(c.id); if (seen.has(k)) return false; seen.add(k); return true; }); } catch (e) {}
  try { const r = await fetchFleet("claims", { status: "all" }, { maxAgeMs: 120000 }); const list = Array.isArray(r) ? r : (r && (r.claims || r.data)) || []; if (Array.isArray(list) && list.length) { const seen = new Set(fleet.map((x) => String(x.id))); list.forEach((c) => { if (!seen.has(String(c.id))) fleet.push(c); }); } } catch (e) {}
  return { sm, details, fleet };
}
// The CHIEF jobs a claim's job # (SmartMoving reference) points to: day, trucks, leads and movers
export function claimJobs(state, refs, hist = {}) {
  const out = {}, want = new Set((refs || []).map((r) => String(r || "").split("-")[0]).filter(Boolean));
  for (const b of want) if (hist[b]) out[b] = hist[b].map((x) => ({ ...x, stage: "" }));
  for (const j of state.jobs || []) { const b = String(j.smNum || "").split("-")[0]; if (!want.has(b)) continue;
    out[b] = (out[b] || []).filter((x) => !(x.smNum === j.smNum && x.date === (j.date || "")));
    out[b].push({ smNum: j.smNum, date: j.date || "", type: j.type || "", truck: j.truck || "", lead: j.lead || "", truck2: j.truck2 || "", lead2: j.lead2 || "", more: (j.more || []).map((m) => ({ truck: m.truck || "", lead: m.lead || "" })), movers: j.movers || [], stage: j.stage || "" }); }
  for (const k of Object.keys(out)) out[k].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return out;
}

// Crew history: { "151086": [{ smNum, date, type, truck, lead, truck2, lead2, more, movers }] } for jobs that have happened
export async function rememberCrews(state) {
  const today = dateToLocal(new Date()).slice(0, 10), st = strongStore();
  const hist = (await st.get("crew-history", { type: "json" })) || {}; let ch = false;
  for (const j of state.jobs || []) {
    if (!j.smNum || !j.date || j.date > today || !(j.truck || j.lead)) continue;
    const b = String(j.smNum).split("-")[0], rec = { smNum: j.smNum, date: j.date, type: j.type || "", truck: j.truck || "", lead: j.lead || "", truck2: j.truck2 || "", lead2: j.lead2 || "", more: (j.more || []).map((m) => ({ truck: m.truck || "", lead: m.lead || "" })), movers: j.movers || [] };
    const list = hist[b] || [], i = list.findIndex((x) => x.smNum === j.smNum && x.date === j.date);
    if (i >= 0 && JSON.stringify(list[i]) === JSON.stringify(rec)) continue;
    if (i >= 0) list[i] = rec; else list.push(rec); hist[b] = list; ch = true;
  }
  if (!ch) return;
  const cut = dateToLocal(new Date(Date.now() - 183 * 864e5)).slice(0, 10);
  for (const k of Object.keys(hist)) { hist[k] = hist[k].filter((x) => x.date >= cut); if (!hist[k].length) delete hist[k]; }
  await st.setJSON("crew-history", hist);
}
export async function crewHistory() { return (await strongStore().get("crew-history", { type: "json" })) || {}; }

/* ---------- Fuel cards: one place per card, shared with Peter's Fleet App ----------
   place: "office" (the ops desk), "box" (red box at the clock-in kiosk), "truck" or "job". Newest move wins (by `at`).
   Card and account numbers are never kept: only the short card id (like 0022-3). */
const FC_KEY = "fuel-cards";
export const FC_TO = { desk: "office", office: "office", ops: "office", redbox: "box", red_box: "box", box: "box", truck: "truck", job: "job" };
export const FC_FROM = { office: "desk", box: "redbox", truck: "truck", job: "job" };
export const fcClean = (v, n = 120) => String(v == null ? "" : v).replace(/\d[\d\s-]{6,}\d/g, "").replace(/\s+/g, " ").trim().slice(0, n);
export const fcNorm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").replace(/\b0+(\d)/g, "$1").trim();
const fcShortId = (v) => (/^\d{4}-\d$/.test(String(v || "").trim()) ? String(v).trim() : "");
export function fcStatus(s) { const x = String(s || "").toLowerCase(); if (!x) return ""; if (/lost|stolen/.test(x)) return "Lost"; if (/cancel|closed|deactiv/.test(x)) return "Cancelled"; if (/wait|pending|order|not (yet )?in/.test(x)) return "Waiting on card"; if (/active|ok|ready|in service|good/.test(x)) return "Active"; return ""; }
export async function fuelCardsDoc() { return (await strongStore().get(FC_KEY, { type: "json" })) || { cards: [], updated: null }; }
async function fcSave(doc) { doc.updated = new Date().toISOString(); await strongStore().setJSON(FC_KEY, doc); }
function fcFind(doc, label, cardNo) {
  const n = fcNorm(label), id = fcShortId(cardNo);
  return doc.cards.find((c) => n && fcNorm(c.label) === n) || (id ? doc.cards.find((c) => c.cardId === id) : null) || null;
}
// details from Peter's app (fuelcard.updated / the one-time load): fill in, never card numbers
function fcInfo(card, d, isNew) {
  const st = fcStatus(d.status); if (st) card.status = st;
  if (d.homeTruck && (isNew || !card.vehicle)) card.vehicle = fcClean(d.homeTruck, 80);
  if (d.restrictions != null && (isNew || !card.restrictions)) card.restrictions = fcClean(d.restrictions, 40);
  const id = fcShortId(d.cardNo); if (id && !card.cardId) card.cardId = id;
}
// one move: m = {label, cardNo, place, truck, jobNum, by, via, note, at, create, info, push}
function fcApply(doc, m) {
  let card = fcFind(doc, m.label, m.cardNo), added = false;
  if (!card) { if (!m.create || !fcClean(m.label, 30)) return { ok: false, error: "unknown card " + fcClean(m.label, 30) }; card = { label: fcClean(m.label, 30).toUpperCase(), vehicle: "", restrictions: "", cardId: "", expires: "", status: "Active", withWho: "", notes: "Added from the Fleet App", check: "" }; doc.cards.push(card); added = true; }
  if (m.info) fcInfo(card, m.info, added);
  const place = FC_TO[m.place] || m.place;
  if (!["office", "box", "truck", "job"].includes(place)) return { ok: true, card, added, moved: false };
  const at = Date.parse(m.at || "") || (m.soft ? 1 : Date.now());
  if ((Date.parse(card.placeAt || "") || 0) > at) return { ok: true, card, added, moved: false, stale: true }; // a newer move already won
  const who = String(m.by || "").includes("@") ? String(m.by).split("@")[0].replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : m.by;
  Object.assign(card, { place, placeAt: new Date(at).toISOString(), truck: place === "truck" || place === "job" ? fcClean(m.truck, 40) : "", jobNum: place === "job" || m.jobNum ? fcClean(m.jobNum, 30) : "", by: fcClean(who, 60), via: fcClean(m.via, 30), note: fcClean(m.note, 200) });
  return { ok: true, card, added, moved: true };
}
export async function fuelCardMoves(moves) {
  const doc = await fuelCardsDoc(); doc.cards = Array.isArray(doc.cards) ? doc.cards : [];
  const res = moves.map((m) => fcApply(doc, m));
  if (res.some((r) => r.moved || r.added || r.ok)) await fcSave(doc);
  // tell Peter's app about moves made on CHIEF's side (never echo his own moves back)
  for (let i = 0; i < moves.length; i++) { const m = moves[i], r = res[i];
    if (m.push && r.moved) r.pushed = await fleetPush("fuelcard", { card: r.card.label, to: FC_FROM[r.card.place], truck: r.card.truck || undefined, jobNum: r.card.jobNum || undefined, by: r.card.by || "Dispatch", via: r.card.via || "CHIEF", at: r.card.placeAt }); }
  return res.map((r) => ({ ok: r.ok, error: r.error, label: r.card && r.card.label, moved: !!r.moved, stale: !!r.stale, added: !!r.added, fleet: r.pushed ? r.pushed.status : undefined, fleetSaid: r.pushed && r.pushed.status >= 300 ? r.pushed.body : undefined }));
}
// load everything from Peter's app (fleet_api what:"fuelcards"); shape kept for checking, never card numbers
export async function fuelCardsFromFleet() {
  const d = await fetchFleet("fuelcards", {}, { maxAgeMs: 0 });
  const list = Array.isArray(d) ? d : d.fuelcards || d.fuelCards || d.cards || d.data || d.items || [];
  const moves = list.filter((x) => x && (x.label || x.name)).map((x) => { const L = x.location && typeof x.location === "object" ? x.location : null; return L ? {
    label: x.label || x.name, cardNo: x.cardNo, create: true,
    info: { status: x.status, homeTruck: x.homeTruck, restrictions: x.restrictions, cardNo: x.cardNo },
    place: L.kind || L.to || "", truck: L.truck, jobNum: L.jobNum, by: L.by, via: "Fleet App", note: L.text, soft: true, at: L.since || L.at } : {
    label: x.label || x.name, cardNo: x.cardNo || x.card_no, create: true,
    info: { status: x.status, homeTruck: x.homeTruck || x.home_truck, restrictions: x.restrictions, cardNo: x.cardNo || x.card_no },
    place: x.to || x.location || x.place || x.where || "", truck: x.truck, jobNum: x.jobNum || x.job_num || x.job,
    by: x.by || x.movedBy || x.moved_by, via: x.via || "Fleet App", note: x.note, soft: true, at: x.at || x.movedAt || x.moved_at || x.updatedAt || x.updated_at }; });
  const res = moves.length ? await fuelCardMoves(moves) : [];
  const first = list[0] || {};
  const shape = (v) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x && typeof x === "object" ? "object" : typeof x === "string" ? (/\d{5,}/.test(x) ? "string(number)" : x.length > 40 ? "string" : x) : typeof x])) : typeof v === "string" ? (/\d{5,}/.test(v) ? "string(number)" : v) : typeof v);
  return { count: list.length, topKeys: Array.isArray(d) ? ["(list)"] : Object.keys(d), cardKeys: Object.keys(first), location: list.slice(0, 16).map((x) => [x.label, shape(x.location), shape(x.status), shape(x.notTurnedIn)]), results: res };
}

// Check an item out or in, in the equipment app (Google), with the private key its linkChief() gave CHIEF. Used for fuel cards.
export async function equipAppMove(id, action, truck, person, notes) {
  const link = await strongStore().get("eq-write-key", { type: "json" });
  if (!link || !link.key) return { ok: false, error: "CHIEF isn't linked to the equipment app yet. In Apps Script, run linkChief once." };
  const base = (process.env.EQUIPMENT_STATUS_URL || "").trim();
  if (!base) return { ok: false, error: "EQUIPMENT_STATUS_URL is missing in Netlify." };
  const u = new URL(base); const exec = u.origin + u.pathname;
  const call = async (act) => {
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 20000);
    try {
      const r = await fetch(exec, { method: "POST", redirect: "follow", headers: { "content-type": "application/json" }, signal: ac.signal,
        body: JSON.stringify({ key: link.key, action: act, ids: [id], truck: fcClean(truck, 40), person: fcClean(person, 60) || "Dispatch", notes: notes || (act === "out" ? "Put in truck from CHIEF" : "Checked in from CHIEF") }) });
      const text = await r.text(); let d; try { d = JSON.parse(text); } catch (e) { return { ok: false, error: /<html/i.test(text) ? "The equipment app needs its new version deployed (Deploy › Manage deployments)." : "The equipment app's answer wasn't readable." }; }
      if (!d.ok) return { ok: false, error: d.error || "The equipment app said no." };
      return { ok: true, done: (d.result && d.result.done) || [], skipped: (d.result && d.result.skipped) || [] };
    } catch (e) { return { ok: false, error: e.name === "AbortError" ? "The equipment app (Google) was slow. Try again." : String(e.message || e) }; }
    finally { clearTimeout(timer); }
  };
  let r = await call(action);
  if (!r.ok) return r;
  const already = r.skipped.some((s) => /already/i.test(s));
  // the Fleet App moved it but the equipment app still has the old state: check in, then out again
  if (action === "out" && !r.done.length && already) { const i = await call("in"); if (i.ok) r = await call("out"); }
  // checking in a card the equipment app already shows as in is fine: we just record where it went
  if (action === "in" && !r.done.length && already) r = { ...r, ok: true, skipped: [] };
  return { ...r, ok: r.ok && (r.done.length > 0 || !r.skipped.length) };
}
export const fuelEquipId = (label) => "fuelcard-" + String(label || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/* ---------- Out-of-town moves: drive time from a job's pick-up city to its drop-off city ----------
   OpenStreetMap's free services: Nominatim finds each city, OSRM gives the driving time. Both ask for light use,
   so cities and city pairs are cached for good, at most one lookup a second, and only a few new ones each run. */
const OT_UA = "CHIEF-FirehouseMovers/1.0 (moving company dispatch app)";
export const OUT_OF_TOWN_MINS = 120;
// "123 Main St, Rowlett, TX 75088" → "Rowlett, TX"
export function cityState(addr, cityHint) {
  const p = String(addr || "").split(",").map((x) => x.trim()).filter(Boolean);
  const last = p[p.length - 1] || "";
  let st = "", city = "";
  const m = last.match(/\b([A-Z]{2})\b(?:\s+\d{5}(?:-\d{4})?)?\s*$/);
  if (m) { st = m[1]; const before = last.slice(0, m.index).replace(/\d+/g, "").trim(); if (before) city = before; else if (p.length >= 2) city = p[p.length - 2].replace(/\d+/g, "").trim(); }
  const hint = String(cityHint || "").replace(/,.*$/, "").replace(/\s+[A-Z]{2}(\s+\d{5})?$/, "").trim();
  if (hint) city = hint;
  if (!city) city = (p.length >= 2 ? p[p.length - 2] : p[0] || "").replace(/\d+/g, "").trim();
  if (!st) st = "TX"; // Firehouse Movers is in North Texas: a city with no state is taken to be in Texas
  return city ? `${city}, ${st}` : "";
}
const otKey = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
const US_STATES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function driveData() { return (await strongStore().get("drive-info-v3", { type: "json" })) || { cities: {}, pairs: {} }; }
// work out drive times for upcoming jobs; `budget` = most new city lookups this run
export async function updateDriveTimes(state, { today, days = 21, budget = 8 } = {}) {
  const doc = await driveData(); doc.cities = doc.cities || {}; doc.pairs = doc.pairs || {};
  const last = new Date(Date.parse(today + "T12:00:00Z") + days * 864e5).toISOString().slice(0, 10);
  const jobs = (state.jobs || []).filter((j) => j.date && j.date >= today && j.date <= last && !/cancel/i.test(String(j.stage || j.status || j.smStatus || "")));
  let lookups = 0, changed = false; const errors = [];
  const city = async (name) => {
    const k = otKey(name); if (!k) return null;
    const c = doc.cities[k];
    if (c && (c.lat != null || Date.now() - (c.at || 0) < 7 * 864e5)) return c.lat != null ? c : null;
    if (lookups >= budget) return undefined; // try again next run
    if (lookups) await sleep(1100);
    lookups++;
    try {
      // search for the city inside its state ("Denison, TX" must not find Denison, Iowa)
      const [cn, sc] = name.split(",").map((x) => x.trim());
      const qs = US_STATES[(sc || "").toUpperCase()] ? `city=${encodeURIComponent(cn)}&state=${encodeURIComponent(US_STATES[sc.toUpperCase()])}` : `q=${encodeURIComponent(name)}`;
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&addressdetails=1&${qs}`, { headers: { "User-Agent": OT_UA, "Accept-Language": "en" } });
      if (!r.ok) { errors.push(`map search ${r.status}`); return undefined; }
      const d = await r.json();
      const want = US_STATES[(sc || "").toUpperCase()];
      const hit = (d || []).find((x) => !want || !x.address || !x.address.state || x.address.state === want);
      doc.cities[k] = hit ? { lat: +hit.lat, lon: +hit.lon, at: Date.now() } : { miss: true, at: Date.now() };
    } catch (e) { errors.push("map search: " + String(e.message || e)); return undefined; }
    changed = true;
    return doc.cities[k].lat != null ? doc.cities[k] : null;
  };
  // pick-up → drop-off for each job, then (today and tomorrow) one crew's drop-off → its next job's pick-up, for 2nd/3rd move ETAs
  const soon = new Date(Date.parse(today + "T12:00:00Z") + 864e5).toISOString().slice(0, 10);
  const wants = crewLegPairs(jobs.filter((j) => j.date <= soon)).map(([x, y]) => [cityState(x.to, x.toCity), cityState(y.from, y.fromCity)]); // today's legs first: they're needed now
  for (const j of jobs) if (j.from && j.to) wants.push([cityState(j.from, j.fromCity), cityState(j.to, j.toCity)]);
  for (const [a, b] of wants) {
    if (!a || !b || otKey(a) === otKey(b)) continue;
    const pk = otKey(a) + "|" + otKey(b);
    if (doc.pairs[pk] && doc.pairs[pk].mins != null) continue;
    const A = await city(a), B = await city(b);
    if (A === undefined || B === undefined) continue;
    if (!A || !B) { doc.pairs[pk] = { from: a, to: b, mins: null, miss: true, at: Date.now() }; changed = true; continue; }
    try {
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${A.lon},${A.lat};${B.lon},${B.lat}?overview=false`, { headers: { "User-Agent": OT_UA } });
      if (!r.ok) errors.push(`route ${r.status}`);
      const d = r.ok ? await r.json() : null;
      const rt = d && d.routes && d.routes[0];
      if (rt) { doc.pairs[pk] = { from: a, to: b, mins: Math.round(rt.duration / 60), miles: Math.round(rt.distance / 1609.34), at: Date.now() }; changed = true; }
      await sleep(1100);
    } catch (e) { errors.push("route: " + String(e.message || e)); }
  }
  // the dashboard map also needs the city of same-city moves (soonest first)
  for (const j of jobs.slice().sort((x, y) => String(x.date).localeCompare(String(y.date)))) {
    if (lookups >= budget) break;
    for (const [ad, h] of [[j.from, j.fromCity], [j.to, j.toCity]]) { const c = ad && cityState(ad, h); if (c && !doc.cities[otKey(c)]) { await city(c); } }
  }
  if (changed) { doc.updated = new Date().toISOString(); await strongStore().setJSON("drive-info-v3", doc); }
  return { doc, lookups, jobs, errors };
}
// two jobs on the same day worked by the same crew (lead or truck in common): [earlier-candidate, later-candidate] both ways
const crewKeys = (j) => [j.lead, j.lead2, j.truck, j.truck2, ...(Array.isArray(j.more) ? j.more.flatMap((m) => [m && m.lead, m && m.truck]) : [])].map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);
export function crewLegPairs(jobs) {
  const out = [], byDay = {};
  for (const j of jobs || []) { if (j.date && (j.to || j.from) && (j.customer || j.smNum)) (byDay[j.date] = byDay[j.date] || []).push(j); }
  for (const day of Object.values(byDay)) for (const a of day) { const ka = crewKeys(a); if (!ka.length) continue;
    if (!a.to) continue;
    for (const b of day) { if (a === b || !b.from || String(a.customer || "").trim().toLowerCase() === String(b.customer || "").trim().toLowerCase()) continue; if (crewKeys(b).some((k) => ka.includes(k))) out.push([a, b]); } }
  return out.slice(0, 400);
}
// drive time from one job's drop-off to another job's pick-up: { mins, miles, from, to } · { same: true } in the same city · null if not known yet
export function legBetween(doc, a, b) {
  const x = cityState(a.to, a.toCity), y = cityState(b.from, b.fromCity);
  if (!x || !y) return null; if (otKey(x) === otKey(y)) return { same: true, from: x, to: y, mins: null };
  const p = (doc.pairs || {})[otKey(x) + "|" + otKey(y)];
  return p && p.mins != null ? { from: x, to: y, mins: p.mins, miles: p.miles } : null;
}
// drive time for one job from the saved data (null if not worked out yet, or same city)
export function driveForJob(doc, j) {
  if (!j || !j.from || !j.to) return null;
  const a = cityState(j.from, j.fromCity), b = cityState(j.to, j.toCity);
  if (!a || !b || otKey(a) === otKey(b)) return null;
  const p = (doc.pairs || {})[otKey(a) + "|" + otKey(b)];
  return p && p.mins != null ? { from: a, to: b, mins: p.mins, miles: p.miles } : null;
}
// map points for a job: pick-up and drop-off city centers we've already looked up ([lat, lon]), or null
export function jobPoints(doc, j) {
  const pt = (addr, hint) => { const c = cityState(addr, hint); const v = c && (doc.cities || {})[otKey(c)]; return v && v.lat != null ? [v.lat, v.lon] : null; };
  if (!j) return null; const a = j.from ? pt(j.from, j.fromCity) : null, b = j.to ? pt(j.to, j.toCity) : null;
  return a || b ? { a, b } : null;
}
export const fmtDrive = (m) => (m >= 60 ? `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`);

/* ---------- Firehouse crew or LLC crew? Only Firehouse crews get fuel cards; LLC crews pay for their own fuel ----------
   Same rules as CHIEF's Crew Jobs page: "Meet @" = Firehouse, "Start @" = LLC (Dispatch emails); "LLC" on the truck or notes;
   otherwise the lead's Firehouse/LLC setting (Settings → crew kinds, tapped on Crew Jobs). No lead and no time yet = "unknown". */
const KIND_SEED = { jorge: "llc", fili: "llc", filiberto: "llc", julian: "llc", eric: "llc", noe: "llc", gio: "llc", moreno: "llc", juan: "llc", brandon: "llc", alex: "llc", jonathan: "fh", isreal: "fh", israel: "fh", joseph: "fh", mark: "fh", leon: "fh", carlos: "fh" };
export function crewKindOfJob(state, j) {
  const t = String(j.crewTime || j.time || "");
  if (/^\s*meet\b/i.test(t)) return "fh";
  if (/^\s*start\b/i.test(t)) return "llc";
  if (/\bLLC\b/i.test((j.truck || "") + " " + (j.notes || "") + " " + (j.kind || ""))) return "llc";
  const lead = String(j.lead || "").trim();
  if (!lead) return "unknown";
  if (/^\*/.test(lead)) return "fh";
  if (/^(A&H|AMG|JNM|STJ)\s+\S/i.test(lead)) return "llc"; // LLC company prefixes as SmartMoving lists them
  const key = lead.split(/\s+/)[0].toLowerCase().replace(/[^a-z]/g, "");
  const map = (state.settings && state.settings.crewKind) || KIND_SEED;
  return map[key] || KIND_SEED[key] || "fh";
}

/* ---------- Inspection problems from the Fleet App: kept by CHIEF, every change recorded ----------
   A change = a new problem, a note added or changed, a status / severity change, a unit going in or out of service,
   or the problem closed in the Fleet App (fixed). Returns the new changes so the 5-minute check can tell you once. */
// ---------- every inspection and who did it (kept a year): for "who does the most inspections" ----------
// fed by the Fleet App's "inspection" webhook and by each unit's lastInspection on every 5-minute check
export async function recordInspections(list) {
  const st = strongStore(), log = (await st.get("insp-log", { type: "json" })) || {}; let n = 0;
  for (const x of list || []) { if (!x || !x.by || !x.at || !x.unit) continue;
    const t = Date.parse(x.at); if (!t) continue; const k = String(x.unit).toUpperCase() + "|" + Math.floor(t / 1000);
    if (log[k]) continue; log[k] = { at: new Date(t).toISOString(), by: personName(x.by), unit: String(x.unit).toUpperCase(), type: x.type || "", result: String(x.result || "").slice(0, 60), problems: +x.problems || 0, oos: !!x.outOfService }; n++; }
  if (!n) return 0;
  const cut = Date.now() - 365 * 864e5; for (const [k, v] of Object.entries(log)) if (Date.parse(v.at) < cut) delete log[k];
  await st.setJSON("insp-log", log); return n;
}
// "doug@firehousemovers.com" → "Doug"
export const personName = (v) => { const t = String(v || "").trim(); if (!t.includes("@")) return t; return t.split("@")[0].replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()); };
export async function syncInspIssues({ maxAgeMs = 60000 } = {}) {
  // The Fleet App sends each problem with an id, its notes [{text, by, at}] (repair notes and work-done records), and once
  // it's closed: resolvedAt, resolvedBy, resolution. Closed problems stay in the list for resolvedDays.
  const st = strongStore(), all = (await st.get("insp-issues", { type: "json" })) || {}, now = await fetchFleet("status", { resolvedDays: 30 }, { maxAgeMs });
  try { await recordInspections((now.units || []).map((u) => u.lastInspection && { ...u.lastInspection, unit: u.id, type: u.type })); } catch (e) {}
  const first = !Object.keys(all).length, changes = [], seen = new Set(), t = Date.now();
  const log = (it, kind, text, from, to, extra) => { const c = { at: t, kind, text, from: from || "", to: to || "", ...(extra || {}) }; (it.changes = it.changes || []).push(c); it.changes = it.changes.slice(-30); if (!first) changes.push({ ...c, key: it.key, unit: it.unit, item: it.item }); };
  const days = (it, end) => Math.max(0, Math.round(((end || t) - (Date.parse(it.opened) || it.firstSeen || t)) / 864e5));
  for (const u of now.units || []) for (const p of u.problems || []) {
    const old = `${u.id}|${p.item}|${p.opened || ""}`, k = p.id ? "id:" + p.id : old;
    if (p.id && !all[k] && all[old]) { all[k] = { ...all[old], key: k }; delete all[old]; } // same problem, now with its id
    seen.add(k);
    let it = all[k];
    const notes = (Array.isArray(p.notes) ? p.notes : []).filter((n) => n && (n.text || n.note)).map((n) => ({ text: String(n.text || n.note).slice(0, 600), by: personName(n.by || n.author || ""), at: n.at || "" }));
    const resolved = !!(p.resolvedAt || p.resolved_at);
    if (!it) { it = all[k] = { key: k, id: p.id || "", unit: u.id, type: u.type, item: p.item, opened: p.opened || "", firstSeen: t, noteKeys: [] };
      if (!resolved) log(it, "new", "New problem reported", "", p.note || "");
      else { it.noteKeys = notes.map((n) => n.text + "|" + n.at); } } // already closed when CHIEF first sees it: keep quietly
    else {
      if (!it.noteKeys) it.noteKeys = notes.map((n) => n.text + "|" + n.at); // notes already there when CHIEF starts reading them: shown, not announced
      if ((it.fleetStatus || "Open") !== (p.status || "Open") && !resolved) log(it, "status", "Status changed", it.fleetStatus || "Open", p.status || "Open");
      if ((it.severity || "") !== (p.severity || "") && it.severity !== undefined) log(it, "severity", "Severity changed", it.severity, p.severity || "");
      if (!!it.outOfService !== !!u.outOfService) log(it, "oos", u.outOfService ? "Unit put out of service" : "Unit back in service", "", "");
      if (it.cleared && !resolved) { log(it, "reopened", "Reopened in the Fleet App", "", ""); delete it.cleared; delete it.resolvedBy; delete it.resolution; }
    }
    // each fleet / repair note once
    const mine = (txt) => (it.chiefNotes || []).some((c) => c.text === txt) || (it.done && it.done.note && it.done.note === txt);
    for (const n of notes) { const nk = n.text + "|" + n.at; if (it.noteKeys.includes(nk)) continue; it.noteKeys.push(nk); if (mine(n.text)) continue; log(it, "note", "Note" + (n.by ? " from " + n.by : ""), "", n.text, { by: n.by }); }
    it.noteKeys = it.noteKeys.slice(-60);
    if (resolved && !it.cleared) {
      const at = Date.parse(p.resolvedAt || p.resolved_at) || t; it.cleared = at; it.resolvedBy = personName(p.resolvedBy || p.resolved_by || ""); it.resolution = p.resolution || "";
      const d = days(it, at); if (!(it.done && Date.now() - it.done.at < 6 * 3600e3)) log(it, "fixed", `Fixed${it.resolvedBy ? " by " + it.resolvedBy : ""}${d ? ` after ${d} day${d > 1 ? "s" : ""}` : ""}`, "", it.resolution || (it.note ? "Was reported as: " + it.note : ""), { by: it.resolvedBy });
    }
    Object.assign(it, { id: p.id || it.id || "", reportedBy: personName(p.reportedBy || ""), assignedTo: personName(p.assignedTo || ""), due: p.due || "", note: p.note || "", notes, severity: p.severity || "", priority: p.priority || "", fleetStatus: p.status || (resolved ? "Resolved" : "Open"), lastSeen: t, outOfService: !!u.outOfService, inspectedBy: (u.lastInspection && u.lastInspection.by) || it.inspectedBy || "" });
    if (resolved) Object.assign(it, { resolvedBy: personName(p.resolvedBy || p.resolved_by || it.resolvedBy || ""), resolution: p.resolution || it.resolution || "" });
  }
  // gone from the list without a resolvedAt (deleted, or older than resolvedDays): treat as cleared
  for (const it of Object.values(all)) if (!seen.has(it.key) && !it.cleared) { it.cleared = t; const d = days(it); log(it, "fixed", `Cleared in the Fleet App${d ? ` after ${d} day${d > 1 ? "s" : ""}` : ""}`, "", it.note ? "Was reported as: " + it.note : ""); }
  const cut = t - 120 * 864e5; for (const [k, it] of Object.entries(all)) if ((it.done ? it.done.at : it.cleared || it.lastSeen || 0) < cut) delete all[k];
  await st.setJSON("insp-issues", all);
  return { all, changes };
}
// problem.note / problem.resolved pushed by the Fleet App: {id, unit, item, status, note, by, at, problem}.
// Saved on that problem (matched by id) and marked as seen so the 5-minute check doesn't announce it a second time.
// Returns {it, kind, text, by} for the phone alert, or null when it was already known.
export async function recordInspChange(d, event) {
  const st = strongStore(), all = (await st.get("insp-issues", { type: "json" })) || {};
  const P = d.problem || {}, id = d.id || P.id || "", unit = String(d.unit || P.unit || "").toUpperCase(), item = String(d.item || P.item || d.problem_item || "").toLowerCase();
  let it = id && all["id:" + id];
  if (!it) it = Object.values(all).find((x) => (id && x.id === id) || (x.unit === unit && item && String(x.item).toLowerCase() === item && !x.cleared));
  if (!it) { const k = id ? "id:" + id : `${unit}|${d.item || P.item || ""}|${P.opened || ""}`; it = all[k] = { key: k, id, unit, item: d.item || P.item || "", opened: P.opened || "", firstSeen: Date.now(), note: P.note || "", noteKeys: [] }; }
  it.noteKeys = it.noteKeys || [];
  const fixed = /resolv|fix|clos|complet/i.test(event), text = String(d.note || P.resolution || d.body || d.text || "").slice(0, 600), by = personName(d.by || P.resolvedBy || ""), at = d.at || P.resolvedAt || "";
  let out = null;
  if (fixed) {
    if (!it.cleared) { it.cleared = Date.parse(at) || Date.now(); it.resolvedBy = by; it.resolution = P.resolution || text; it.fleetStatus = d.status || "Resolved";
      (it.changes = it.changes || []).push({ at: Date.now(), kind: "fixed", text: "Fixed" + (by ? " by " + by : ""), from: "", to: it.resolution, by });
      if (!(it.done && Date.now() - it.done.at < 6 * 3600e3)) out = { it, kind: "fixed", text: it.resolution, by }; } // you closed it from CHIEF: no alert back
  } else {
    const nk = text + "|" + at;
    if (text && (it.chiefNotes || []).some((c) => c.text === text)) { if (!it.noteKeys.includes(nk)) it.noteKeys.push(nk); } // your own note coming back
    else if (text && !it.noteKeys.includes(nk)) { it.noteKeys.push(nk); (it.notes = it.notes || []).push({ text, by, at }); (it.changes = it.changes || []).push({ at: Date.now(), kind: "note", text: "Note" + (by ? " from " + by : ""), from: "", to: text, by }); out = { it, kind: "note", text, by }; }
  }
  it.changes = (it.changes || []).slice(-30);
  await st.setJSON("insp-issues", all); return out;
}

// ---------- inspection race: who's ahead on inspections this week / this month / last 30 days, and every time the lead changes ----------
//   blob "insp-race": { month, leader, leaderSince, changes:[{at,month,from,to,count,margin}], daily:{date:[[name,count]...]}, winners:{month:{name,count}} }
export async function inspRace() {
  const st = strongStore();
  const log = Object.values((await st.get("insp-log", { type: "json" })) || {});
  const nowL = dateToLocal(new Date()), today = nowL.slice(0, 10), month = today.slice(0, 7);
  const wd = new Date(today + "T12:00:00Z"), mon = new Date(wd); mon.setUTCDate(wd.getUTCDate() - ((wd.getUTCDay() + 6) % 7)); const week = mon.toISOString().slice(0, 10);
  const d30 = dateToLocal(new Date(Date.now() - 29 * 864e5)).slice(0, 10);
  const stand = (from, to) => { const by = {};
    for (const x of log) { const d = dateToLocal(new Date(x.at)).slice(0, 10); if (d < from || (to && d > to) || !x.by) continue;
      const p = (by[x.by] = by[x.by] || { name: x.by, count: 0, trucks: 0, trailers: 0, found: 0, days: new Set(), last: "" });
      p.count++; if (/truck/i.test(x.type) || /^TRK/.test(x.unit)) p.trucks++; else p.trailers++; p.found += x.problems || 0; p.days.add(d); if (x.at > p.last) p.last = x.at; }
    return Object.values(by).map((p) => ({ ...p, days: p.days.size })).sort((a, b) => b.count - a.count || b.days - a.days || a.name.localeCompare(b.name)); };
  const standings = { week: stand(week), month: stand(month + "-01"), d30: stand(d30) };
  const race = (await st.get("insp-race", { type: "json" })) || { changes: [], daily: {}, winners: {} };
  race.changes = race.changes || []; race.daily = race.daily || {}; race.winners = race.winners || {};
  let changed = null;
  // a new month: last month's leader is the winner, the race starts over
  if (race.month && race.month !== month) {
    const [y, m] = race.month.split("-").map(Number), last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    const w = stand(race.month + "-01", last)[0]; if (w) race.winners[race.month] = { name: w.name, count: w.count };
    race.leader = ""; race.leaderSince = "";
  }
  race.month = month;
  const M = standings.month, top = M[0], second = M[1];
  // the lead only changes hands when someone gets strictly ahead (a tie keeps the current leader)
  const cur = M.find((p) => p.name === race.leader);
  if (top && top.count > 0 && (!cur || top.count > cur.count) && top.name !== race.leader) {
    changed = { at: new Date().toISOString(), month, from: race.leader || "", to: top.name, count: top.count, margin: top.count - ((cur && cur.name !== top.name ? cur.count : second && second.count) || 0) };
    race.changes.unshift(changed); race.changes = race.changes.slice(0, 200); race.leader = top.name; race.leaderSince = today;
  }
  race.daily[today] = M.slice(0, 10).map((p) => [p.name, p.count]);
  const cut = dateToLocal(new Date(Date.now() - 120 * 864e5)).slice(0, 10);
  for (const k of Object.keys(race.daily)) if (k < cut) delete race.daily[k];
  await st.setJSON("insp-race", race);
  return { today, week, month, standings, race, changed };
}
