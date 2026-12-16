// Storage vault map (WHS and WHS B spreadsheets): which customer's vaults sit where.
//   GET /api/vaults                 (CHIEF)   → { warehouses: { "WHS B": { updated, source, vaults:[{label,row,spot,level,cell}] } } }
//   PUT /api/vaults {name, vaults}  (CHIEF or API key) → replaces that warehouse's list
import { json, CORS, isAppUser, isApiClient, getJSON, setJSON, notify } from "../lib/core.mjs";
import { getStore } from "@netlify/blobs";
// each warehouse has its own key (vaults/WHS, vaults/WHS B, vaults/FHM POD) so two uploads close together can't undo each other
const vstore = () => { try { return getStore({ name: "chief", consistency: "strong" }); } catch (e) { return getStore("chief"); } };
async function readMap() {
  const st = vstore(), map = { warehouses: {} };
  try { const { blobs } = await st.list({ prefix: "vaults/" }); for (const b of blobs) { const w = await st.get(b.key, { type: "json" }); if (w) map.warehouses[b.key.slice(7)] = w; } } catch (e) {}
  const old = await getJSON("vault-map", null); // the first copy (one key for all), used for any warehouse not moved yet
  if (old && old.warehouses) for (const [k, v] of Object.entries(old.warehouses)) if (!map.warehouses[k]) map.warehouses[k] = v;
  return map;
}
const s = (v, n = 80) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);
  if (req.method === "GET") { const m = await readMap(); m.changes = ((await getJSON("vault-changes", [])) || []).slice(0, 300); return json(m); }
  if (req.method === "PUT" || req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const name = s(b.name, 30); if (!name) return json({ error: "name needed (WHS, WHS B or FHM POD)" }, 400);
    const vaults = (Array.isArray(b.vaults) ? b.vaults : []).slice(0, 3000).map((v) => { const o = { label: s(v.label), row: s(v.row, 10), spot: s(v.spot, 12), level: s(v.level, 5), cell: s(v.cell, 10) };
      // FHM PODs (portable storage): where the POD is, the job #, move-in date and notes from the accountability sheet
      if (v.kind === "pod") { o.kind = "pod"; for (const [k, n] of [["loc", 60], ["job", 20], ["since", 20], ["note", 200]]) if (v[k]) o[k] = s(v[k], n); }
      return o; }).filter((v) => v.label);
    // what changed since the last upload: vaults moved, added or taken out, per customer (empty spots don't count as customers)
    let prev = null; try { prev = await vstore().get("vaults/" + name, { type: "json" }); } catch (e) {}
    const changes = prev && Array.isArray(prev.vaults) && prev.vaults.length ? diffVaults(name, prev.vaults, vaults) : [];
    // layout: the sheet's other labels (ROW n, S1-S3, AISLE n, doors, office…) for the map view; kept from the last upload when not sent
    let layout = Array.isArray(b.layout) ? b.layout.slice(0, 1500).map((x) => ({ cell: s(x.cell, 10), text: s(x.text, 40) })).filter((x) => x.cell && x.text) : null;
    if (!layout) { try { const prev = await vstore().get("vaults/" + name, { type: "json" }); if (prev && Array.isArray(prev.layout)) layout = prev.layout; } catch (e) {} }
    await vstore().setJSON("vaults/" + name, { updated: new Date().toISOString(), source: s(b.source, 200), vaults, ...(layout ? { layout } : {}) });
    if (changes.length) {
      const log = (await getJSON("vault-changes", [])) || [], at = new Date().toISOString();
      changes.forEach((c) => log.unshift({ at, wh: name, ...c }));
      const cut = new Date(Date.now() - 365 * 864e5).toISOString();
      await setJSON("vault-changes", log.filter((x) => x.at >= cut).slice(0, 2000));
      // a big reshuffle (sheet redone) gets one summary alert instead of one line per customer
      const icon = { moved: "🔀", added: "➕", "moved in": "🆕", removed: "➖", "moved out": "📤", renamed: "✏️" };
      const lines = changes.slice(0, 12).map((c) => `${icon[c.kind] || "•"} ${c.who} — ${c.kind}${c.text ? ": " + c.text : ""}`);
      const moved = changes.filter((c) => c.kind === "moved").length;
      await notify({ kind: "vault", title: `🔐 ${name}: ${changes.length === 1 ? changes[0].who + " " + changes[0].kind : changes.length + " vault changes" + (moved ? ` (${moved} moved)` : "")}`,
        message: lines.join("\n") + (changes.length > 12 ? `\n…and ${changes.length - 12} more on the Vaults page` : ""), click: (process.env.URL || "") + "/#vaults", clickLabel: "Open Vaults" }).catch(() => {});
    }
    return json({ ok: true, name, count: vaults.length, changes: changes.length });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/vaults"] };

// compare two uploads of one warehouse: for each customer, which spots they lost and gained
const where = (v) => [v.row ? "Row " + v.row : "", v.spot, v.level].filter(Boolean).join(" ") || v.cell;
const isEmptyL = (l) => /^\s*(empty|ev)\s*$/i.test(l || "");
function diffVaults(name, before, after) {
  const pod = after.some((v) => v.kind === "pod") || before.some((v) => v.kind === "pod");
  const spotOf = (v) => (pod ? v.spot || v.cell : v.cell);
  const by = (list) => { const m = {}; for (const v of list) { if (isEmptyL(v.label)) continue; const k = String(v.label).trim().toUpperCase(); (m[k] = m[k] || { who: String(v.label).trim(), vs: [] }).vs.push(v); } return m; };
  const A = by(before), B = by(after), out = [];
  const label = (v) => (pod ? v.spot + (v.loc ? " · " + v.loc : "") : where(v));
  for (const k of new Set([...Object.keys(A), ...Object.keys(B)])) {
    const a = A[k] ? A[k].vs : [], b = B[k] ? B[k].vs : [], as = new Set(a.map(spotOf)), bs = new Set(b.map(spotOf));
    const lost = a.filter((v) => !bs.has(spotOf(v))), gained = b.filter((v) => !as.has(spotOf(v)));
    // a POD whose location changed (WB → customer city) counts as a move too
    const podMoves = pod ? b.filter((v) => { const o = a.find((x) => spotOf(x) === spotOf(v)); return o && String(o.loc || "") !== String(v.loc || ""); }) : [];
    const who = (B[k] || A[k]).who;
    if (lost.length && gained.length) out.push({ who, kind: "moved", text: `${lost.map(label).join(", ")} → ${gained.map(label).join(", ")}`, from: lost.map((v) => v.cell), to: gained.map((v) => v.cell) });
    else if (gained.length) out.push({ who, kind: a.length ? "added" : "moved in", text: `${gained.length} ${pod ? "POD" : "vault"}${gained.length === 1 ? "" : "s"} · ${gained.map(label).join(", ")}`, to: gained.map((v) => v.cell) });
    else if (lost.length) out.push({ who, kind: b.length ? "removed" : "moved out", text: `${lost.length} ${pod ? "POD" : "vault"}${lost.length === 1 ? "" : "s"} · ${lost.map(label).join(", ")}`, from: lost.map((v) => v.cell) });
    for (const v of podMoves) { const o = a.find((x) => spotOf(x) === spotOf(v)); out.push({ who, kind: "moved", text: `${v.spot}: ${o.loc || "?"} → ${v.loc || "?"}` }); }
  }
  return out.sort((x, y) => x.who.localeCompare(y.who));
}
