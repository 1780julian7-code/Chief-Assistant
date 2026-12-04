// The Field iPads for CHIEF's iPads page (signed in with CHIEF_PASSWORD). See fetchIpads in ../lib/core.mjs.
import { json, isAppUser, fetchIpads } from "../lib/core.mjs";

export default async (req) => {
  if (!process.env.CHIEF_PASSWORD) return json({ error: "Set CHIEF_PASSWORD in Netlify first." }, 500);
  if (!isAppUser(req)) return json({ error: "wrong password" }, 401);
  try { return json(await fetchIpads({ fresh: new URL(req.url).searchParams.get("fresh") === "1" })); }
  catch (e) { return json({ error: String(e.message || e) }, 502); }
};

export const config = { path: "/api/devices" };
