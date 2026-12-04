// The Field iPads from SimpleMDM, for CHIEF's Devices page.
// Needs SIMPLEMDM_API_KEY in Netlify (SimpleMDM → Settings → API → a key with read access to Devices).
// Only everyday fields go to the page: no IMEI, ICCID, UDID, MAC or IP addresses.
import { json, isAppUser } from "../lib/core.mjs";

let cache = { at: 0, data: null };
const BASE = "https://a.simplemdm.com/api/v1";

async function sm(path, key) {
  const r = await fetch(BASE + path, { headers: { Authorization: "Basic " + Buffer.from(key + ":").toString("base64") } });
  if (r.status === 401) { const e = new Error("SimpleMDM didn't accept the API key."); e.code = "auth"; throw e; }
  if (!r.ok) throw new Error("SimpleMDM error " + r.status);
  return r.json();
}

async function all(path, key) {
  const out = []; let after = "";
  for (let i = 0; i < 20; i++) {
    const page = await sm(`${path}${path.includes("?") ? "&" : "?"}limit=100${after ? "&starting_after=" + after : ""}`, key);
    out.push(...(page.data || []));
    if (!page.has_more || !(page.data || []).length) break;
    after = page.data[page.data.length - 1].id;
  }
  return out;
}

export default async (req) => {
  if (!process.env.CHIEF_PASSWORD) return json({ error: "Set CHIEF_PASSWORD in Netlify first." }, 500);
  if (!isAppUser(req)) return json({ error: "wrong password" }, 401);
  const key = (process.env.SIMPLEMDM_API_KEY || "").trim();
  if (!key) return json({ error: "not_configured", detail: "Add SIMPLEMDM_API_KEY in Netlify." }, 503);
  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  if (cache.data && Date.now() - cache.at < (fresh ? 15000 : 90000)) return json(cache.data);
  try {
    const devs = await all("/devices", key);
    let groups = {};
    try { (await all("/device_groups", key)).forEach((g) => { groups[g.id] = (g.attributes || {}).name || ""; }); } catch (e) {}
    const devices = devs.map((d) => {
      const a = d.attributes || {}, g = ((d.relationships || {}).device_group || {}).data;
      return {
        id: d.id, name: a.name || "", deviceName: a.device_name || "", model: a.model_name || "", os: a.os_version || "",
        phone: a.phone_number || "", battery: a.battery_level || "", capacity: a.device_capacity ?? null, free: a.available_device_capacity ?? null,
        lastSeen: a.last_seen_at || "", status: a.status || "", serial: a.serial_number || "", enrolledAt: a.enrolled_at || "",
        group: g ? groups[g.id] || "" : "", carrier: a.current_carrier_network || a.subscriber_carrier_network || "",
      };
    });
    cache = { at: Date.now(), data: { ok: true, asOf: new Date().toISOString(), devices } };
    return json(cache.data);
  } catch (e) {
    return json({ error: String(e.message || e) }, e.code === "auth" ? 502 : 502);
  }
};

export const config = { path: "/api/devices" };
