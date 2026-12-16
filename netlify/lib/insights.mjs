// "What stands out": once a day CHIEF looks across claims, truck & trailer problems, reviews, inspections and attendance,
// finds patterns (claims climbing for someone, a unit that keeps coming back with the same problem, a review dip…)
// and asks Claude for a short plain-English note with a next step for each. One AI call a day; the facts are computed here.
import { strongStore, dateToLocal } from "./core.mjs";

const isoD = (v) => { v = String(v || ""); if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10); const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };
const nm = (n) => String(n || "").replace(/^[\s*]+/, "").trim();
const norm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\b(the|a|an|is|are|on|in|of|and|needs?|replace|repair|fix|broken|damaged?|left|right|front|rear)\b/g, " ").replace(/\s+/g, " ").trim();

export async function insightFacts(now = new Date()) {
  const st = strongStore(), today = dateToLocal(now).slice(0, 10), ago = (n) => dateToLocal(new Date(now.getTime() - n * 864e5)).slice(0, 10);
  const [arch, iss, rv, P, log] = await Promise.all(["claims-archive", "insp-issues", "reviews", "progress", "insp-log"].map((k) => st.get(k, { type: "json" }).catch(() => null)));
  const facts = { today, claimsByPerson: [], repeatProblems: [], problemHeavyUnits: [], reviewDips: [], lowReviews7d: [], attendance30d: [], inspections30d: [] };
  // claims per person: last 30 days vs the 30 before
  const cl = Object.values(arch || {}), per = {};
  for (const c of cl) { const d = isoD(c.received || c.date); if (!d || d < ago(60)) continue; for (const p of [...new Set((c.people || []).map(nm))]) { if (!p) continue; const o = (per[p] = per[p] || { name: p, last30: 0, prior30: 0, claims: [] }); if (d >= ago(30)) { o.last30++; o.claims.push(`${c.num} ${c.customer || ""} ${d}${(c.items || []).length ? " (" + c.items.slice(0, 2).join("; ").slice(0, 80) + ")" : ""}`); } else o.prior30++; } }
  facts.claimsByPerson = Object.values(per).filter((o) => o.last30 >= 2 || o.last30 - o.prior30 >= 2).sort((a, b) => b.last30 - a.last30).slice(0, 8);
  // trucks & trailers: the same problem reported again within 60 days, and units with the most problems
  const issues = Object.values(iss || {}).filter((i) => i.unit), byUnit = {};
  for (const i of issues) { const d = isoD(i.opened) || (i.firstSeen ? dateToLocal(new Date(i.firstSeen)).slice(0, 10) : ""); if (d && d < ago(60)) continue; (byUnit[i.unit] = byUnit[i.unit] || []).push({ item: String(i.item || "").slice(0, 80), d, open: !i.cleared && !i.done, oos: !!i.outOfService }); }
  for (const [u, list] of Object.entries(byUnit)) {
    const g = {}; for (const x of list) { const k = norm(x.item).split(" ").slice(0, 3).join(" "); if (k) (g[k] = g[k] || []).push(x); }
    for (const [k, xs] of Object.entries(g)) if (xs.length >= 2) facts.repeatProblems.push({ unit: u, problem: xs[0].item, times: xs.length, dates: xs.map((x) => x.d).filter(Boolean).sort(), stillOpen: xs.some((x) => x.open) });
    const open = list.filter((x) => x.open); if (open.length >= 3 || open.some((x) => x.oos)) facts.problemHeavyUnits.push({ unit: u, open: open.length, outOfService: open.some((x) => x.oos), items: open.slice(0, 4).map((x) => x.item) });
  }
  facts.repeatProblems.sort((a, b) => b.times - a.times); facts.repeatProblems = facts.repeatProblems.slice(0, 8); facts.problemHeavyUnits = facts.problemHeavyUnits.sort((a, b) => b.open - a.open).slice(0, 6);
  // reviews: anyone whose last-30-day average dropped, and every low review this week
  const R = Object.values(rv || {}), rp = {};
  for (const r of R) { const d = r.date || ""; if (d < ago(90)) continue; for (const p of r.crew || []) { const k = nm(p).replace(/^(A&H|AMG|JNM|STJ)\s+/i, ""); if (!k) continue; const o = (rp[k] = rp[k] || { name: k, l: [], p: [] }); (d >= ago(30) ? o.l : o.p).push(+r.stars || 0); } }
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  facts.reviewDips = Object.values(rp).filter((o) => o.l.length >= 3 && o.p.length >= 3 && avg(o.p) - avg(o.l) >= 0.3).map((o) => ({ name: o.name, last30: +avg(o.l).toFixed(2), before: +avg(o.p).toFixed(2), reviews30: o.l.length })).slice(0, 6);
  facts.lowReviews7d = R.filter((r) => (r.date || "") >= ago(7) && +r.stars <= 3).map((r) => ({ customer: r.name, stars: r.stars, date: r.date, crew: (r.crew || []).slice(0, 4), text: String(r.text || "").slice(0, 160) }));
  // attendance problems logged in Crew Progress (no-shows, late, called out, left early) in 30 days
  for (const p of Object.values((P || {}).people || {})) { const a = (p.attendance || []).filter((x) => (x.date || "") >= ago(30)); if (a.length >= 2) facts.attendance30d.push({ name: p.name, count: a.length, types: a.map((x) => x.type).join(", ") }); }
  // inspections in 30 days (top and bottom of the people who inspect)
  const L = Object.values(log || {}).filter((x) => x.by && dateToLocal(new Date(x.at)).slice(0, 10) >= ago(30)), ic = {};
  for (const x of L) ic[x.by] = (ic[x.by] || 0) + 1;
  const ir = Object.entries(ic).sort((a, b) => b[1] - a[1]); facts.inspections30d = { total: L.length, top: ir.slice(0, 3), fewest: ir.slice(-3).reverse() };
  return facts;
}

export async function whatStandsOut(now = new Date()) {
  const facts = await insightFacts(now);
  if (!process.env.ANTHROPIC_API_KEY) return { facts, text: "", err: "AI is off (no ANTHROPIC_API_KEY)" };
  const system = "You are CHIEF, the dispatch assistant for Firehouse Movers (a moving company in Lewisville, Texas). You write a short daily note for Julian, the dispatch manager, called 'What stands out'. Use ONLY the facts given (JSON). Pick the 3 to 5 things most worth his attention today: patterns, not routine. Examples: someone whose claims are climbing, a truck or trailer that keeps coming back with the same problem, a unit with several open problems or out of service, a review dip for a crew member, repeated attendance problems, a low review this week. For each: one bullet starting with a bold short headline, then one or two plain sentences with the specific names, units, counts and dates from the facts, then 'Next step:' with one concrete action. Be fair: say 'tied to' or 'on the crew for' rather than blaming. Never invent numbers or names. If nothing stands out, say so in one line. No intro, no sign-off. Plain text with '• ' bullets and **bold** headlines only.";
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 1800, system, messages: [{ role: "user", content: "Facts for " + facts.today + ":\n" + JSON.stringify(facts) }] }) });
  const j = await r.json().catch(() => ({}));
  const text = ((j.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || "").trim();
  return { facts, text, err: r.ok ? "" : String((j.error && j.error.message) || r.status) };
}
