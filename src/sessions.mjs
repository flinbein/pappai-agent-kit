// Which session belongs to which lease. The history itself stays with the provider.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MethodError } from './runtime.mjs';

const COLUMNS = ['owner', 'lease', 'mcpLease', 'settings', 'title', 'preview', 'createdAt', 'updatedAt', 'turn', 'state'], JSON_COLUMNS = ['settings', 'state'];
const encode = ([k, v]) => JSON_COLUMNS.includes(k) ? JSON.stringify(v) : v;

/** @typedef {{session: string, owner: string | null, lease: string, mcpLease: string | null, settings: object, title: string | null, preview: string | null,
 *   createdAt: number, updatedAt: number, turn: string | null, state: object}} Row
 *  owner: the lease of the profile that made the session; null for one made in this APP. turn: the one that runs. state: what the APP itself keeps */

export class SessionIndex {
  #db;
  constructor(file) {
    mkdirSync(dirname(file), {recursive: true, mode: 0o700});
    this.#db = new DatabaseSync(file);
    this.#db.function('fold', {deterministic: true}, text => text === null ? null : String(text).toLowerCase());
    this.#db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions(session TEXT PRIMARY KEY, owner TEXT, lease TEXT NOT NULL, mcpLease TEXT, settings TEXT NOT NULL,
        title TEXT, preview TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, turn TEXT, state TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS cut(session TEXT NOT NULL, turn TEXT NOT NULL, PRIMARY KEY(session, turn)) STRICT;
      CREATE INDEX IF NOT EXISTS by_owner ON sessions(owner); CREATE INDEX IF NOT EXISTS by_lease ON sessions(lease);
      CREATE INDEX IF NOT EXISTS by_use ON sessions(updatedAt, session);`);
  }
  #row(r) { return r ? {...r, settings: JSON.parse(r.settings), state: JSON.parse(r.state)} : null; }

  add({session, ...fields}) {
    const now = Date.now();
    const row = {owner: null, mcpLease: null, settings: {}, title: null, preview: null, createdAt: now, updatedAt: now, turn: null, state: {}, ...fields};
    this.#db.prepare(`INSERT INTO sessions(session, ${COLUMNS.join()}) VALUES(?${', ?'.repeat(COLUMNS.length)})`).run(session, ...COLUMNS.map(k => encode([k, row[k]])));
  }
  /** @returns {Row | null} */
  get(session) { return this.#row(this.#db.prepare('SELECT * FROM sessions WHERE session = ?').get(session)); }
  update(session, patch) {
    const fields = Object.entries(patch);
    for (const [k] of fields) if (!COLUMNS.includes(k)) throw new Error(`Unknown field of a session: ${k}`);
    if (fields.length) this.#db.prepare(`UPDATE sessions SET ${fields.map(([k]) => `${k} = ?`)} WHERE session = ?`).run(...fields.map(encode), session);
  }
  /** One page, the last used first. Without owner: the sessions of everybody. */
  list({owner, search, cursor, limit = 20}) {
    let after = null;
    if (cursor !== undefined) {
      try { after = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { /* refused below */ }
      if (!Array.isArray(after) || !Number.isInteger(after[0]) || typeof after[1] !== 'string') throw new MethodError('agent.invalid_cursor', 'The cursor is not from this list');
    }
    const where = [], values = [];
    if (owner !== undefined) { where.push('owner IS ?'); values.push(owner); }
    if (search) { where.push('(instr(fold(title), ?) OR instr(fold(preview), ?))'); values.push(search.toLowerCase(), search.toLowerCase()); }
    if (after) { where.push('(updatedAt, session) < (?, ?)'); values.push(...after); }
    const rows = this.#db.prepare(`SELECT * FROM sessions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updatedAt DESC, session DESC LIMIT ?`).all(...values, limit + 1).map(r => this.#row(r));
    const more = rows.length > limit;
    if (more) rows.pop();
    return {rows, cursor: more ? Buffer.from(JSON.stringify([rows.at(-1).updatedAt, rows.at(-1).session])).toString('base64url') : undefined};
  }

  /** The sessions whose turn runs, or ran when the APP died. */
  working() { return this.#db.prepare('SELECT * FROM sessions WHERE turn IS NOT NULL').all().map(r => this.#row(r)); }
  /** The running turn died with the provider: later it must not look as if somebody had interrupted it. */
  cut(session) {
    this.#db.prepare('INSERT OR IGNORE INTO cut(session, turn) SELECT session, turn FROM sessions WHERE session = ? AND turn IS NOT NULL').run(session);
    this.update(session, {turn: null});
  }
  wasCut(session, turn) { return !!this.#db.prepare('SELECT 1 FROM cut WHERE session = ? AND turn = ?').get(session, turn); }
  remove(session) { for (const table of ['sessions', 'cut']) this.#db.prepare(`DELETE FROM ${table} WHERE session = ?`).run(session); }
  /** The IDs of one profile's sessions, or of all without an owner. */
  owned(owner) {
    const rows = owner === undefined ? this.#db.prepare('SELECT session FROM sessions ORDER BY rowid').all() : this.#db.prepare('SELECT session FROM sessions WHERE owner IS ? ORDER BY rowid').all(owner);
    return rows.map(r => r.session);
  }
  /** The sessions that end with a lease: those that work through it and those of its profile. */
  byLease(lease) { return this.#db.prepare('SELECT * FROM sessions WHERE lease = ? OR owner = ? ORDER BY rowid').all(lease, lease).map(r => this.#row(r)); }
  leases() { return this.#db.prepare('SELECT lease FROM sessions UNION SELECT owner FROM sessions WHERE owner IS NOT NULL').all().map(r => r.lease); }
  close() { this.#db.close(); }
}

/** The row, when the caller may know of it. A profile must not learn that a session of another one exists. */
export function visible(row, call) {
  if (!row || (call.lease && row.owner !== call.lease)) throw new MethodError('agent.session_not_found', 'No such session');
  return row;
}

/** At the start: removes the sessions whose lease was deleted while the APP was down. A suspended lease keeps them. */
export async function sweepLeases(runtime, index, remove) {
  await Promise.all(index.leases().map(async lease => {
    try { await runtime.call(lease, '$.lease.get'); } catch (e) {
      if (e.code === 'pappai.not_found') for (const row of index.byLease(lease)) await remove(row);
    }
  }));
}
