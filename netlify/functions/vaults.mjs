// Storage vault map (WHS and WHS B spreadsheets): which customer's vaults sit where.
//   GET /api/vaults                 (CHIEF)   → { warehouses: { "WHS B": { updated, source, vaults:[{label,row,spot,level,cell}] } } }
//   PUT /api/vaults {name, vaults}  (CHIEF or API key) → replaces that warehouse's list
import { json, CORS, isAppUser, isApiClient, getJSON, setJSON } from "../lib/core.mjs";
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
  if (req.method === "GET") return json(await readMap());
  if (req.method === "PUT" || req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const name = s(b.name, 30); if (!name) return json({ error: "name needed (WHS, WHS B or FHM POD)" }, 400);
    const vaults = (Array.isArray(b.vaults) ? b.vaults : []).slice(0, 3000).map((v) => { const o = { label: s(v.label), row: s(v.row, 10), spot: s(v.spot, 12), level: s(v.level, 5), cell: s(v.cell, 10) };
      // FHM PODs (portable storage): where the POD is, the job #, move-in date and notes from the accountability sheet
      if (v.kind === "pod") { o.kind = "pod"; for (const [k, n] of [["loc", 60], ["job", 20], ["since", 20], ["note", 200]]) if (v[k]) o[k] = s(v[k], n); }
      return o; }).filter((v) => v.label);
    // layout: the sheet's other labels (ROW n, S1-S3, AISLE n, doors, office…) for the map view; kept from the last upload when not sent
    let layout = Array.isArray(b.layout) ? b.layout.slice(0, 1500).map((x) => ({ cell: s(x.cell, 10), text: s(x.text, 40) })).filter((x) => x.cell && x.text) : null;
    if (!layout) { try { const prev = await vstore().get("vaults/" + name, { type: "json" }); if (prev && Array.isArray(prev.layout)) layout = prev.layout; } catch (e) {} }
    await vstore().setJSON("vaults/" + name, { updated: new Date().toISOString(), source: s(b.source, 200), vaults, ...(layout ? { layout } : {}) });
    return json({ ok: true, name, count: vaults.length });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/vaults"] };
