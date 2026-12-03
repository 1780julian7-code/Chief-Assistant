// Documents CHIEF keeps for you: upload, open and delete files (signed in with CHIEF_PASSWORD).
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import { json, isAppUser, CORS } from "../lib/core.mjs";

const MAX = 4 * 1024 * 1024; // Netlify functions accept about 6 MB per request
const files = () => getStore("chief-files");

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!process.env.CHIEF_PASSWORD) return json({ error: "Set CHIEF_PASSWORD in Netlify environment variables, then redeploy." }, 500);
  if (!isAppUser(req)) return json({ error: "wrong password" }, 401);
  const parts = new URL(req.url).pathname.replace(/\/+$/, "").split("/"); // ["", "api", "files", id?]
  const id = parts[3] ? decodeURIComponent(parts[3]) : "";

  // POST /api/files  (body = the file, headers content-type and x-file-name) → {id}
  if (!id && req.method === "POST") {
    const buf = await req.arrayBuffer();
    if (!buf.byteLength) return json({ error: "empty file" }, 400);
    if (buf.byteLength > MAX) return json({ error: "That file is over 4 MB. Save it as a smaller PDF or add it as a link." }, 413);
    const newId = crypto.randomBytes(9).toString("hex");
    const name = decodeURIComponent(req.headers.get("x-file-name") || "file").slice(0, 200);
    const type = (req.headers.get("content-type") || "application/octet-stream").slice(0, 120);
    await files().set(newId, buf, { metadata: { name, type, size: buf.byteLength, added: Date.now() } });
    return json({ id: newId, name, type, size: buf.byteLength });
  }
  if (!id || !/^[a-f0-9]{8,40}$/.test(id)) return json({ error: "not found" }, 404);

  // GET /api/files/:id → the file
  if (req.method === "GET") {
    const r = await files().getWithMetadata(id, { type: "arrayBuffer" });
    if (!r || !r.data) return json({ error: "not found" }, 404);
    const m = r.metadata || {};
    return new Response(r.data, { headers: { ...CORS, "content-type": m.type || "application/octet-stream", "cache-control": "private, max-age=3600",
      "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(m.name || "file")}`, "x-content-type-options": "nosniff" } });
  }
  // DELETE /api/files/:id
  if (req.method === "DELETE") { await files().delete(id); return json({ ok: true }); }
  return json({ error: "not found" }, 404);
};

export const config = { path: ["/api/files", "/api/files/*"] };
