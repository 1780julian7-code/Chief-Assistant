// Pictures crew members posted in the Firehouse GroupMe group, filed under whoever took/sent them.
// Only the picture links (i.groupme.com, public), who sent them, when, and the message text are kept.
//   GET  /api/groupme                 → { pics:[{id,uid,sender,url,at,text,group}], map:{uid:person}, groups, at }
//   POST /api/groupme                 → one-time import key (15 min) for the logged-in GroupMe web page
//   POST /api/groupme {map:{uid,person}} → say which employee a GroupMe sender is (person:"" to undo)
//   POST /api/groupme {hide:id}       → hide a picture (not a work photo)
//   PUT  /api/groupme {items, group}  → add pictures (x-import-token or app login)
import { json, CORS, isAppUser, strongStore } from "../lib/core.mjs";
const s = (v, n = 120) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const st = strongStore(), KEY = "groupme-pics";
  let viaKey = false; const tk = req.headers.get("x-import-token");
  if (tk && req.method === "PUT") { const k = await st.get("groupme-import", { type: "json" }).catch(() => null); viaKey = !!(k && k.tok === tk && k.exp > Date.now()); }
  if (!viaKey && !isAppUser(req)) return json({ error: "unauthorized" }, 401);
  const all = (await st.get(KEY, { type: "json" })) || { pics: {}, map: {}, hidden: {}, groups: {} };
  all.pics = all.pics || {}; all.map = all.map || {}; all.hidden = all.hidden || {}; all.groups = all.groups || {};
  if (req.method === "PUT") {
    const b = await req.json().catch(() => null); if (!b || !Array.isArray(b.items)) return json({ error: "items required" }, 400);
    const group = s(b.group, 80); let added = 0;
    if (b.groupId) all.groups[s(b.groupId, 20)] = { name: group, at: Date.now(), last: s(b.lastId, 30) || (all.groups[s(b.groupId, 20)] || {}).last || "" };
    for (const it of b.items.slice(0, 5000)) {
      const url = s(it.url, 200), id = s(it.id, 40) + ":" + s(it.n || 0, 3);
      if (!(/^https:\/\/i\.groupme\.com\/[\w.\-]+$/.test(url) || /^https:\/\/m\.groupme\.com\/uploads\/[0-9a-f]{16,40}\/[\w.\-]+$/.test(url)) || all.pics[id]) continue;
      all.pics[id] = { id, uid: s(it.uid, 20), sender: s(it.sender, 60), url, at: +it.at || 0, text: s(it.text, 300), group };
      added++;
    }
    await st.setJSON(KEY, all);
    return json({ ok: true, added, total: Object.keys(all.pics).length });
  }
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (b.map && b.map.uid) { const uid = s(b.map.uid, 20); if (b.map.person) all.map[uid] = s(b.map.person, 60); else delete all.map[uid]; await st.setJSON(KEY, all); return json({ ok: true }); }
    if (b.hide) { all.hidden[s(b.hide, 50)] = Date.now(); await st.setJSON(KEY, all); return json({ ok: true }); }
    if (b.unhide) { delete all.hidden[s(b.unhide, 50)]; await st.setJSON(KEY, all); return json({ ok: true }); }
    const tok = crypto.randomUUID(); await st.setJSON("groupme-import", { tok, exp: Date.now() + 15 * 60e3 }); return json({ ok: true, tok });
  }
  const pics = Object.values(all.pics).filter((p) => !all.hidden[p.id]).sort((a, b) => b.at - a.at);
  return json({ pics, map: all.map, groups: all.groups });
};
export const config = { path: ["/api/groupme"] };
