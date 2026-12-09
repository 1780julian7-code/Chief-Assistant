// Storage vault map (WHS and WHS B spreadsheets): which customer's vaults sit where.
//   GET /api/vaults                 (CHIEF)   → { warehouses: { "WHS B": { updated, source, vaults:[{label,row,spot,level,cell}] } } }
//   PUT /api/vaults {name, vaults}  (CHIEF or API key) → replaces that warehouse's list
import { json, CORS, isAppUser, isApiClient, getJSON, setJSON } from "../lib/core.mjs";
const s = (v, n = 80) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!isAppUser(req) && !isApiClient(req)) return json({ error: "wrong password" }, 401);
  const map = (await getJSON("vault-map", null)) || { warehouses: {} };
  if (req.method === "GET") return json(map);
  if (req.method === "PUT" || req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const name = s(b.name, 30); if (!name) return json({ error: "name needed (WHS, WHS B or FHM POD)" }, 400);
    const vaults = (Array.isArray(b.vaults) ? b.vaults : []).slice(0, 3000).map((v) => { const o = { label: s(v.label), row: s(v.row, 10), spot: s(v.spot, 12), level: s(v.level, 5), cell: s(v.cell, 10) };
      // FHM PODs (portable storage): where the POD is, the job #, move-in date and notes from the accountability sheet
      if (v.kind === "pod") { o.kind = "pod"; for (const [k, n] of [["loc", 60], ["job", 20], ["since", 20], ["note", 200]]) if (v[k]) o[k] = s(v[k], n); }
      return o; }).filter((v) => v.label);
    map.warehouses[name] = { updated: new Date().toISOString(), source: s(b.source, 200), vaults };
    await setJSON("vault-map", map);
    return json({ ok: true, name, count: vaults.length });
  }
  return json({ error: "method not allowed" }, 405);
};
export const config = { path: ["/api/vaults"] };
