import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

// Run the actual Worker and storage shim against an isolated in-memory database.
// Fleet responses are synthetic. No real credentials, network, or dispatch data.
const shim = new URL('../cloudflare/blobs-shim.mjs', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  return specifier === '@netlify/blobs' ? { url: shim, shortCircuit: true } : next(specifier, context);
} });
const { default: worker } = await import('../cloudflare/worker.mjs');
const { dedupeCrew, dateToLocal } = await import('../netlify/lib/core.mjs');
const sql = new DatabaseSync(':memory:');
class Query {
  constructor(query, args = []) { this.query = query; this.args = args; }
  bind(...args) { return new Query(this.query, args); }
  async first() { return sql.prepare(this.query).get(...this.args) ?? null; }
  async all() { return { results: sql.prepare(this.query).all(...this.args) }; }
  async run() { return { meta: { changes: Number(sql.prepare(this.query).run(...this.args).changes) } }; }
}
const DB = { prepare: q => new Query(q), async batch(stmts) {
  sql.exec('BEGIN'); try { const results = []; for (const s of stmts) results.push(await s.run()); sql.exec('COMMIT'); return results; }
  catch (e) { sql.exec('ROLLBACK'); throw e; }
} };
const env = { DB, CHIEF_PASSWORD: 'local-test-only', FLEET_KEY: 'local-test-only', FLEET_ANON: 'local-test-only', FLEET_URL: 'https://fleet.test', FLEET_PUSH_URL: '', NTFY_TOPIC: '', TWILIO_ACCOUNT_SID: '', CHIEF_OPEN: '0' };
const today = dateToLocal(new Date()).slice(0, 10);
const crews = [{ name: 'Test Crew', truck: 'TEST-1', inspection: 'pending' }];
const units = [{ id: 'TEST-1', type: 'truck', problems: [{ id: 'test-problem', item: 'light', status: 'Open', opened: new Date().toISOString() }] }];
globalThis.fetch = async (url, opts) => {
  assert.equal(String(url), 'https://fleet.test/rest/v1/rpc/fleet_api', 'unexpected outbound request');
  assert.equal(JSON.parse(opts.body).p.what, 'status');
  return Response.json({ crews, units });
};
const call = async (path, method = 'GET', body, pass = env.CHIEF_PASSWORD) => {
  const waits = [];
  const req = new Request('https://chief.test' + path, { method, headers: { 'x-chief-pass': pass, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const res = await worker.fetch(req, env, { waitUntil: p => waits.push(p) });
  await Promise.all(waits);
  return { status: res.status, data: await res.json() };
};
const roster = Array.from({ length: 100 }, (_, i) => ({ id: 'c'+i, name: 'First'+i+' Last'+i, phone: String(1000000000+i), updatedAt: Date.now() }));
const job = { id: 'j1', smNum: '11111-1', date: today, customer: 'Synthetic Customer', truck: 'TEST-1', lead: 'Test Crew', stage: 'Scheduled', updatedAt: Date.now() };
test('Worker state sync retains jobs, notes, crew merge, revisions and deletions', async () => {
  assert.equal((await call('/api/state', 'GET', undefined, 'wrong')).status, 401);
  let r = await call('/api/state'); assert.equal(r.status, 200);
  const base = r.data.state;
  const dupe = { id:'dupe', name: roster[0].name, phone: roster[0].phone, updatedAt: roster[0].updatedAt-1 };
  const notes = Array.from({length:20},(_,i)=>({id:'n'+i,text:'Note '+i,updatedAt:Date.now()-1000}));
  const seed = {...base,crew:[...roster,dupe],jobs:[job],notes};
  r = await call('/api/state','PUT',{state:seed}); assert.equal(r.status,200); assert.equal(r.data.state.crew.length,100); assert.ok(r.data.state.tombstones.dupe); assert.equal(r.data.state.jobs[0].id,'j1');
  const rev = r.data.rev;
  r = await call('/api/state'); assert.equal(r.status,200); assert.equal(r.data.rev,rev); assert.equal(r.data.state.notes.length,20);
  const state = r.data.state;
  const jobEdit = {...job,stage:'En Route',updatedAt:Date.now()+1};
  r = await call('/api/state','PUT',{state:{...state,jobs:[jobEdit]}}); assert.equal(r.status,200); assert.equal(r.data.state.jobs[0].stage,'En Route');
  // A stale second tab must not undo that change, but may add a newer note.
  r = await call('/api/state','PUT',{state:{...state,notes:[...state.notes,{id:'fresh',text:'Offline edit',updatedAt:Date.now()+10}]}}); assert.equal(r.status,200); assert.equal(r.data.state.jobs[0].stage,'En Route'); assert.ok(r.data.state.notes.some(x=>x.id==='fresh'));
  const now = Date.now()+20;
  r = await call('/api/state','PUT',{state:{...r.data.state,tombstones:{...r.data.state.tombstones,n0:now}}}); assert.equal(r.status,200); assert.ok(!r.data.state.notes.some(x=>x.id==='n0'));
  const massive = Object.fromEntries(r.data.state.notes.map(x=>[x.id,now+200]));
  const result = await call('/api/state','PUT',{state:{...r.data.state,tombstones:{...r.data.state.tombstones,...massive}}}); assert.equal(result.status,200); assert.equal(result.data.state.notes.length,r.data.state.notes.length,'mass deletion guard');
  const persisted = await call('/api/state'); assert.equal(persisted.data.state.jobs[0].stage,'En Route');
  // Verify duplicate cleanup on GET itself and that it preserves unrelated fields.
  const {getStore}=await import('../cloudflare/blobs-shim.mjs');
  const toClean={...persisted.data.state,crew:[...persisted.data.state.crew,{...roster[1],id:'read-dupe',updatedAt:0}]};
  await getStore('chief').setJSON('state',toClean);
  const clean=await call('/api/state'); assert.equal(clean.status,200); assert.equal(clean.data.state.crew.length,100); assert.ok(clean.data.state.tombstones['read-dupe']); assert.deepEqual(clean.data.state.jobs,toClean.jobs); assert.deepEqual(clean.data.state.notes,toClean.notes);
});
test('Inspection view still reads a synthetic Fleet status and open issue', async ()=>{
  const r=await call('/api/insp?date='+today); assert.equal(r.status,200); assert.equal(r.data.error,''); assert.deepEqual(r.data.day.crews,crews); assert.equal(r.data.issues[0].id,'test-problem');
});
test('Browser and server dedupe agree for duplicate names/numbers and aliases',()=>{
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8'); const i=html.indexOf('function dedupeCrew(state)'); const j=html.indexOf('function adopt(s)',i); const f=runInNewContext(html.slice(i,j)+'\ndedupeCrew');
  const crew=[...roster,{id:'same',name:roster[0].name,phone:roster[0].phone},{id:'a',name:'Test Person'},{id:'b',name:'Test Person Jr',phone:'9876543210'},{id:'c',name:'Case A.'},{id:'d',name:'Case Alias'}];
  const a={crew:structuredClone(crew),tombstones:{}}, b=structuredClone(a);
  assert.equal(dedupeCrew(a),f(b));
  const tidy=s=>({crew:s.crew.map(({updatedAt,...rest})=>rest),deleted:Object.keys(s.tombstones).sort()});
  assert.deepEqual(JSON.parse(JSON.stringify(tidy(a))),JSON.parse(JSON.stringify(tidy(b))));
});
