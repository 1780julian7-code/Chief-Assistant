// The Field iPads for CHIEF's iPads page (signed in with CHIEF_PASSWORD). See fetchIpads in ../lib/core.mjs.
import { json, isAppUser, fetchIpads, saveIpadList } from "../lib/core.mjs";

export default async (req) => {
  if (!process.env.CHIEF_PASSWORD) return json({ error: "Set CHIEF_PASSWORD in Netlify first." }, 500);
  if (!isAppUser(req)) return json({ error: "wrong password" }, 401);
  // POST {devices:[{id,name,deviceName,model,os,phone,serial}], asOf} → replace the pasted list (used until SIMPLEMDM_API_KEY is set)
  if (req.method === "POST") {
    const b = await req.json().catch(() => null);
    if (!b || !Array.isArray(b.devices) || !b.devices.length) return json({ error: "devices required" }, 400);
    return json({ ok: true, saved: (await saveIpadList(b.devices, b.asOf)).devices.length });
  }
  try { return json(await fetchIpads({ fresh: new URL(req.url).searchParams.get("fresh") === "1" })); }
  catch (e) { return json({ error: String(e.message || e) }, 502); }
};

export const config = { path: "/api/devices" };
