// Runs in a logged-in app.smartmoving.com tab. Reads every job's BOL signatures + crew timeline for a day and sends them
// to CHIEF. Usage: await bolCollect("YYYY-MM-DD", "<one-time CHIEF import token>")  → {ok, jobs, alerts}
async function bolCollect(date, tok) {
  const API = "https://smartmoving-prod-api2.azurewebsites.net/api/";
  const sm = JSON.parse(localStorage.getItem("SmartMoving.CurrentUser") || "{}").token;
  const H = { Authorization: "Bearer " + sm, "Content-Type": "application/json" };
  const get = async (p) => { const r = await fetch(API + p, { headers: H }); if (!r.ok) throw new Error(p.split("/")[0] + " " + r.status); return r.json(); };
  const [y, m, d] = date.split("-"), body = JSON.stringify({ branchIds: ["e84a8636-7161-453f-bf70-a9f800a5813d"] });
  const post = async (p) => (await fetch(API + p + `/${y}/${m}/${d}`, { method: "POST", headers: H, body })).json();
  const jobs = [...(await post("dispatch/jobs")), ...(await post("dispatch/multi-day-jobs"))].filter((j, i, a) => j && j.id && a.findIndex((x) => x.id === j.id) === i && !/cancel/i.test(j.opportunityStatus || ""));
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
        controls = [...b.matchAll(/data-id="id(\d+)"/g)].map((mm, n) => { const i = mm.index, v = cv["id" + mm[1]] || {};
          const kind = (b.slice(Math.max(0, i - 80), i).match(/class="([\w-]+)/) || [])[1] || "";
          return { n: n + 1, kind: /initial/.test(kind) ? "initials" : /signature/.test(kind) ? "signature" : /text/.test(kind) ? "textbox" : kind, label: txt(b.slice(Math.max(0, i - 900), i)).replace(/div class.*$/, "").slice(-240), at: v.signedAt || "" }; });
      }
      out.push({ jobId: j.id, oppId: j.opportunityId, jobNumber: j.jobNumber, customer: (j.customer && (j.customer.name || j.customer.fullName)) || j.jobName || "", type: j.jobTypeName || j.type || "",
        crew: (j.jobCrewMembers || []).map((c) => c.name || c.displayName || [c.firstName, c.lastName].filter(Boolean).join(" ")).filter(Boolean),
        completedAt: j.completedAtUtc || "", activity: (act || []).map((a) => ({ d: a.description, at: a.createdAtUtc, by: a.addedByUserDisplayName })),
        doc: bolDoc ? { id: bolDoc.id, title: bolDoc.title, completedAt: bolDoc.completedAtUtc || "", isComplete: !!bolDoc.isComplete } : null, controls });
    } catch (e) { out.push({ jobId: j.id, jobNumber: j.jobNumber, customer: "", error: String(e.message || e) }); }
  }
  const r = await fetch("https://chief-assistant7.netlify.app/api/bol", { method: "PUT", headers: { "content-type": "application/json", "x-import-token": tok }, body: JSON.stringify({ date, jobs: out.filter((x) => !x.error) }) });
  return { status: r.status, res: await r.json().catch(() => ({})), jobs: out.length, errors: out.filter((x) => x.error).length };
}
