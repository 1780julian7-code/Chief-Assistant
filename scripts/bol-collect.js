// Runs in a logged-in app.smartmoving.com tab. Reads every job's BOL signatures + crew timeline for a day and sends them
// to CHIEF. Usage: await bolCollect("YYYY-MM-DD", "<one-time CHIEF import token>")  → {ok, jobs, alerts}
async function bolCollect(date, tok) {
  const API = "https://smartmoving-prod-api2.azurewebsites.net/api/";
  const sm = JSON.parse(localStorage.getItem("SmartMoving.CurrentUser") || "{}").token;
  const H = { Authorization: "Bearer " + sm, "Content-Type": "application/json" };
  const get = async (p) => { const r = await fetch(API + p, { headers: H }); if (!r.ok) throw new Error(p.split("/")[0] + " " + r.status); return r.json(); };
  const [y, m, d] = date.split("-"), body = JSON.stringify({ branchIds: ["e84a8636-7161-453f-bf70-a9f800a5813d"] });
  const post = async (p) => (await fetch(API + p + `/${y}/${m}/${d}`, { method: "POST", headers: H, body })).json();
  const jobs = [...(await post("dispatch/jobs")), ...(await post("dispatch/multi-day-jobs"))].filter((j, i, a) => j && j.id && a.findIndex((x) => x.id === j.id) === i && !/cancel|lost/i.test(j.opportunityStatus || ""));
  const txt = (h) => h.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
  const sums = {}, out = [];
  for (const j of jobs) {
    try {
      const act = await get(`jobs/${j.id}/crew-activity`).catch(() => []);
      const sum = sums[j.opportunityId] || (sums[j.opportunityId] = await get(`opportunities/${j.opportunityId}/quote/documents/summary`).catch(() => ({ jobs: [] })));
      const mine = ((sum.jobs || []).find((x) => x.id === j.id) || {}).documents || [];
      const bolDoc = mine.find((x) => x.type === "Contract" && /bol|bill of lading/i.test(x.title || "")) || mine.find((x) => x.type === "Contract");
      let controls = [];
      if (bolDoc) {
        const doc = await get(`jobs/${j.id}/documents/${bolDoc.id}`); const b = String(doc.body || ""), cv = doc.controlValues || {};
        const meta = bolBoxes(b);
        controls = [...b.matchAll(/data-id="id(\d+)"/g)].map((mm, n) => { const i = mm.index, v = cv["id" + mm[1]] || {}, m = meta["id" + mm[1]] || {};
          const kind = (b.slice(Math.max(0, i - 80), i).match(/class="([\w-]+)/) || [])[1] || "";
          return { n: n + 1, kind: /initial/.test(kind) ? "initials" : /signature/.test(kind) ? "signature" : /text/.test(kind) ? "textbox" : kind, label: txt(b.slice(Math.max(0, i - 900), b.lastIndexOf("<", i))).slice(-240),
            base: m.base || "", caption: m.caption || "", signer: m.signer || "", at: v.signedAt || ((v.signatureImage || v.initialsImage || v.value) ? (doc.lastUpdatedAtUtc || doc.completedAtUtc || new Date().toISOString()) : ""), mark: !!(v.signatureImage || v.initialsImage) }; });
      }
      out.push({ jobId: j.id, oppId: j.opportunityId, jobNumber: j.jobNumber, customer: (j.customer && j.customer.name) || j.jobName || "", type: j.jobTypeName || j.type || "",
        crew: [],
        completedAt: j.completedAtUtc || "", activity: (act || []).map((a) => ({ d: a.description, at: a.createdAtUtc, by: a.addedByUserDisplayName })),
        doc: bolDoc ? { id: bolDoc.id, title: bolDoc.title, completedAt: bolDoc.completedAtUtc || "", isComplete: !!bolDoc.isComplete } : null, controls });
    } catch (e) { out.push({ jobId: j.id, jobNumber: j.jobNumber, customer: "", error: String(e.message || e) }); }
  }
  const r = await fetch("https://chief-assistant7.netlify.app/api/bol", { method: "PUT", headers: { "content-type": "application/json", "x-import-token": tok }, body: JSON.stringify({ date, jobs: out.filter((x) => !x.error) }) });
  return { status: r.status, res: await r.json().catch(() => ({})), jobs: out.length, errors: out.filter((x) => x.error).length };
}

// Lays the BOL out off-screen (no scripts, images or handlers) to read, for each box: the caption printed under it and its color
// (blue = crew lead / Firehouse rep, red = customer), and the paragraph the box belongs to (shared by side-by-side boxes).
function bolBoxes(body) {
  const doc = new DOMParser().parseFromString(body, "text/html");
  doc.querySelectorAll("script,img,iframe,link,object,embed,video,audio").forEach((e) => e.remove());
  doc.querySelectorAll("*").forEach((e) => [...e.attributes].forEach((a) => { if (/^on/i.test(a.name) || /^(src|href|srcset)$/i.test(a.name)) e.removeAttribute(a.name); }));
  const host = document.createElement("div"); host.style.cssText = "position:absolute;left:-99999px;top:0;width:900px;visibility:hidden";
  host.innerHTML = doc.body.innerHTML; document.body.appendChild(host);
  const els = [...host.querySelectorAll("[data-id]")], texts = [], w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT); let nd;
  while ((nd = w.nextNode())) { const t = nd.textContent.replace(/\s+/g, " ").trim(); if (!t || els.some((e) => e.contains(nd))) continue; texts.push({ nd, t }); }
  const after = (a, x) => !!(a.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING);
  const hue = (c) => { const m = String(c).match(/(\d+),\s*(\d+),\s*(\d+)/); if (!m) return ""; const [r, g, b] = [+m[1], +m[2], +m[3]]; return b > r + 40 && b > 120 ? "blue" : r > b + 60 && r > 150 ? "red" : ""; };
  const out = {}; let base = "", capEnd = null;
  els.forEach((el, i) => {
    const nx = els[i + 1];
    const between = texts.filter((x) => (capEnd ? after(capEnd, x.nd) : true) && after(x.nd, el));
    const ctx = between.map((x) => x.t).filter((t) => !/^(signature|\(required\)|signature \(required\))$/i.test(t)).join(" ").trim();
    if (ctx.replace(/[^a-z]/gi, "").length >= 25) base = ctx.slice(-240);
    const capNodes = texts.filter((x) => after(el, x.nd) && (!nx || !after(nx, x.nd)) && !/^signature|^\(required\)$|^initial \(req/i.test(x.t)).slice(0, 2);
    const cap = capNodes.length ? [capNodes[0], ...(capNodes[1] && capNodes[1].t.length < 40 ? [capNodes[1]] : [])] : [];
    const caption = cap.map((x) => x.t).join(" ").slice(0, 80), color = cap[0] ? hue(getComputedStyle(cap[0].nd.parentElement).color) : "";
    const signer = /carrie\s*r|firehouse movers representative|truck number|trailer number/i.test(caption) || color === "blue" ? "crew" : /shipper|@customername|customer/i.test(caption) || color === "red" ? "customer" : "";
    out[el.dataset.id] = { base, caption, signer };
    if (cap.length) capEnd = cap[cap.length - 1].nd; else capEnd = el;
  });
  host.remove(); return out;
}
