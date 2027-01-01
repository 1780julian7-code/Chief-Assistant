import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
const shim = new URL('../cloudflare/blobs-shim.mjs', import.meta.url).href;
registerHooks({ resolve: (s, c, n) => s === '@netlify/blobs' ? { url: shim, shortCircuit: true } : n(s, c) });
const sql = new DatabaseSync(':memory:');
class Q { constructor(q, a = []) { this.q = q; this.a = a; } bind(...a) { return new Q(this.q, a); }
  async first() { return sql.prepare(this.q).get(...this.a) ?? null; } async all() { return { results: sql.prepare(this.q).all(...this.a) }; }
  async run() { return { meta: { changes: Number(sql.prepare(this.q).run(...this.a).changes) } }; } }
globalThis.__CHIEF_ENV = { DB: { prepare: (q) => new Q(q), async batch(l) { const r = []; for (const s of l) r.push(await s.run()); return r; } } };
process.env.NTFY_TOPIC = 'test-only';
const pushed = []; globalThis.fetch = async (u, o) => { assert.match(String(u), /^https:\/\/ntfy\.sh/, 'unexpected outbound ' + u); pushed.push(String(o.body)); return new Response('{}'); };
const core = await import('../netlify/lib/core.mjs');
const { runAlerts } = await import('../netlify/functions/alerts.mjs');
const { getStore } = await import('../cloudflare/blobs-shim.mjs'); const st = getStore('chief');
const now = new Date('2026-12-31T21:25:00-06:00'), ms = now.getTime(), M = 60e3;
const job = (o = {}) => ({ id: 'a', smNum: '11111-1', date: '2026-12-31', customer: 'Test Customer', truck: 'TRL 21', lead: 'Alex', truck2: 'TRL 03', lead2: 'Jorge', stage: 'Done', smStatus: 'Completed', track: [{ s: 'Loading', t: ms - 11 * 60 * M }, { s: 'Done', t: ms - 7 * M }], updatedAt: 1, ...o });
const K = '2026-12-31|11111-1|status|done';
test('missed status: found once, skipped when announced, too new or too old', () => {
  const real = Date.now; Date.now = () => ms;
  try {
    const RD = Date; globalThis.Date = class extends RD { constructor(...a) { super(...(a.length ? a : [ms])); } static now() { return ms; } };
    try {
      const ev = core.missedStatusChanges({ jobs: [job()] }, {}, ms); assert.equal(ev.length, 1); assert.match(ev[0].text, /Alex & Jorge are done with Test Customer/); assert.equal(ev[0].was, 'Loading');
      assert.equal(core.missedStatusChanges({ jobs: [job()] }, { [K]: 1 }, ms).length, 0);
      for (const ago of [1, 7 * 60]) assert.equal(core.missedStatusChanges({ jobs: [job({ track: [{ s: 'Done', t: ms - ago * M }] })] }, {}, ms).length, 0);
      assert.equal(core.missedStatusChanges({ jobs: [job({ smCancelled: { at: 1 } })] }, {}, ms).length, 0);
    } finally { globalThis.Date = RD; }
  } finally { Date.now = real; }
});
test('stale statuses: only with an open job and 2 quiet hours', () => {
  const open = job({ stage: 'Loading', track: [{ s: 'Loading', t: ms - 180 * M }] });
  assert.equal(core.staleStatus({ jobs: [open] }, {}, ms).open.length, 1);
  assert.equal(core.staleStatus({ jobs: [open] }, { jobsAt: ms - 30 * M }, ms), null);
  assert.equal(core.staleStatus({ jobs: [job()] }, {}, ms), null);
  assert.equal(core.staleStatus({ jobs: [job({ stage: 'Scheduled', track: [] })] }, {}, ms), null);
});
test('5-minute check sends each alert once', async () => {
  const RD = Date; globalThis.Date = class extends RD { constructor(...a) { super(...(a.length ? a : [ms])); } static now() { return ms; } };
  try {
    const open = job({ id: 'b', smNum: '22222-1', customer: 'Open Customer', stage: 'Loading', track: [{ s: 'Loading', t: ms - 180 * M }] });
    await st.setJSON('job-alerted', { '2026-12-31|22222-1|status|loading': ms });
    await st.setJSON('smlive-seen', { t: ms - M, signedIn: true });
    await st.setJSON('state', { jobs: [job(), open], settings: {} });
    await runAlerts(now); await runAlerts(now);
    const log = await st.get('alert-log', { type: 'json' });
    assert.equal(log.filter((a) => /done/i.test(a.title) && /Test Customer/.test(a.message)).length, 1);
    assert.ok((await st.get('job-alerted', { type: 'json' }))[K]);
    assert.equal(log.filter((a) => /out of date/.test(a.title)).length, 0, 'a fresh Done means statuses are flowing');
    await st.setJSON('state', { jobs: [open], settings: {} });
    await runAlerts(now); await runAlerts(now);
    assert.equal((await st.get('alert-log', { type: 'json' })).filter((a) => /out of date/.test(a.title)).length, 1);
  } finally { globalThis.Date = RD; }
});
