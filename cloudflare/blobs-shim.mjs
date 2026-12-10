// Stand-in for @netlify/blobs on Cloudflare: the same getStore() API CHIEF's code already uses, stored in D1 (SQLite),
// which is strongly consistent, so conditional writes (onlyIfNew / onlyIfMatch) work like they did on Netlify.
// Values are kept as text: JSON as is, binary files as base64, split into 1.5 MB pieces (D1 rows top out near 2 MB).
const CHUNK = 1_500_000;
let ready = null;
const db = () => { const d = globalThis.__CHIEF_ENV && globalThis.__CHIEF_ENV.DB; if (!d) throw new Error("D1 database binding DB is missing"); return d; };
export function initBlobs() {
  if (!ready) ready = db().batch([
    db().prepare("CREATE TABLE IF NOT EXISTS blobs (store TEXT NOT NULL, key TEXT NOT NULL, kind TEXT, value TEXT, meta TEXT, ver INTEGER NOT NULL DEFAULT 1, parts INTEGER NOT NULL DEFAULT 0, updated INTEGER, PRIMARY KEY (store, key))"),
    db().prepare("CREATE TABLE IF NOT EXISTS blob_parts (store TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL, value TEXT, PRIMARY KEY (store, key, n))"),
    db().prepare("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT)"),
  ]).catch((e) => { ready = null; throw e; });
  return ready;
}
const toB64 = (buf) => { const b = new Uint8Array(buf); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (s) => { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out.buffer; };
function encode(value) {
  if (value instanceof ArrayBuffer) return { kind: "b64", text: toB64(value) };
  if (ArrayBuffer.isView(value)) return { kind: "b64", text: toB64(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)) };
  if (typeof Blob !== "undefined" && value instanceof Blob) throw new Error("pass an ArrayBuffer, not a Blob");
  return { kind: "text", text: String(value) };
}
function decode(kind, text, type) {
  if (text == null) return null;
  if (type === "json") return JSON.parse(kind === "b64" ? new TextDecoder().decode(fromB64(text)) : text);
  if (type === "arrayBuffer") return kind === "b64" ? fromB64(text) : new TextEncoder().encode(text).buffer;
  if (type === "blob") return new Blob([kind === "b64" ? fromB64(text) : text]);
  return kind === "b64" ? new TextDecoder().decode(fromB64(text)) : text;
}
class Store {
  constructor(name) { this.name = name; }
  async _row(key) {
    await initBlobs();
    const r = await db().prepare("SELECT kind, value, meta, ver, parts FROM blobs WHERE store = ? AND key = ?").bind(this.name, key).first();
    if (!r) return null;
    let text = r.value;
    if (r.parts > 0) { const ps = await db().prepare("SELECT value FROM blob_parts WHERE store = ? AND key = ? ORDER BY n").bind(this.name, key).all(); text = (ps.results || []).map((p) => p.value).join(""); }
    return { kind: r.kind, text, meta: r.meta ? JSON.parse(r.meta) : {}, etag: String(r.ver) };
  }
  async get(key, opts = {}) { const r = await this._row(key); return r ? decode(r.kind, r.text, opts.type) : null; }
  async getWithMetadata(key, opts = {}) { const r = await this._row(key); return r ? { data: decode(r.kind, r.text, opts.type), etag: r.etag, metadata: r.meta } : null; }
  async getMetadata(key) { const r = await this._row(key); return r ? { etag: r.etag, metadata: r.meta } : null; }
  async set(key, value, opts = {}) {
    await initBlobs();
    const { kind, text } = encode(value), meta = JSON.stringify(opts.metadata || {}), now = Date.now();
    const big = text.length > CHUNK, head = big ? null : text, parts = big ? Math.ceil(text.length / CHUNK) : 0;
    let res;
    if (opts.onlyIfNew) res = await db().prepare("INSERT INTO blobs (store, key, kind, value, meta, ver, parts, updated) VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (store, key) DO NOTHING").bind(this.name, key, kind, head, meta, parts, now).run();
    else if (opts.onlyIfMatch) res = await db().prepare("UPDATE blobs SET kind = ?, value = ?, meta = ?, ver = ver + 1, parts = ?, updated = ? WHERE store = ? AND key = ? AND ver = ?").bind(kind, head, meta, parts, now, this.name, key, Number(opts.onlyIfMatch) || -1).run();
    else res = await db().prepare("INSERT INTO blobs (store, key, kind, value, meta, ver, parts, updated) VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (store, key) DO UPDATE SET kind = excluded.kind, value = excluded.value, meta = excluded.meta, ver = blobs.ver + 1, parts = excluded.parts, updated = excluded.updated").bind(this.name, key, kind, head, meta, parts, now).run();
    const changed = !!(res && res.meta && res.meta.changes > 0);
    if (!changed) return { modified: false, etag: undefined };
    const stmts = [db().prepare("DELETE FROM blob_parts WHERE store = ? AND key = ?").bind(this.name, key)];
    for (let i = 0; i < parts; i++) stmts.push(db().prepare("INSERT INTO blob_parts (store, key, n, value) VALUES (?, ?, ?, ?)").bind(this.name, key, i, text.slice(i * CHUNK, (i + 1) * CHUNK)));
    await db().batch(stmts);
    const v = await db().prepare("SELECT ver FROM blobs WHERE store = ? AND key = ?").bind(this.name, key).first();
    return { modified: true, etag: v ? String(v.ver) : undefined };
  }
  async setJSON(key, obj, opts = {}) { return this.set(key, JSON.stringify(obj), opts); }
  async delete(key) { await initBlobs(); await db().batch([db().prepare("DELETE FROM blobs WHERE store = ? AND key = ?").bind(this.name, key), db().prepare("DELETE FROM blob_parts WHERE store = ? AND key = ?").bind(this.name, key)]); }
  async list(opts = {}) {
    await initBlobs();
    const p = String(opts.prefix || "").replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    const r = await db().prepare("SELECT key, ver FROM blobs WHERE store = ? AND key LIKE ? ESCAPE '\\' ORDER BY key").bind(this.name, p).all();
    return { blobs: (r.results || []).map((x) => ({ key: x.key, etag: String(x.ver) })), directories: [] };
  }
}
export function getStore(opts) { return new Store(typeof opts === "string" ? opts : (opts && opts.name) || "default"); }
export function getDeployStore() { return getStore("deploy"); }
