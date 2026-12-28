// Which session belongs to which lease. The history itself stays with the provider.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MethodError } from './runtime.mjs';

const COLUMNS = ['owner', 'lessor', 'lease', 'mcpLease', 'settings', 'title', 'preview', 'createdAt', 'updatedAt', 'turn', 'state'], JSON_COLUMNS = ['settings', 'state'];
const encode = ([k, v]) => JSON_COLUMNS.includes(k) ? JSON.stringify(v) : v;

/** @typedef {{session: string, owner: string | null, lessor: string | null, lease: string | null, mcpLease: string | null, settings: object, title: string | null, preview: string | null,
 *   createdAt: number, updatedAt: number, turn: string | null, state: object}} Row
 *  owner: the lease of the profile that made the session; null for one made in this APP. lease: null for an unbound session, which works only
 *  in a terminal, with what the window lends. lessor: who gave the lease and so owns the session; null also when it is not known yet. turn: the one that runs. state: what the APP itself keeps */

export class SessionIndex {
  #db;
  constructor(file) {
    mkdirSync(dirname(file), {recursive: true, mode: 0o700});
    this.#db = new DatabaseSync(file);
    this.#db.function('fold', {deterministic: true}, text => text === null ? null : String(text).toLowerCase());
    const table = name => `CREATE TABLE IF NOT EXISTS ${name}(session TEXT PRIMARY KEY, owner TEXT, lessor TEXT, lease TEXT, mcpLease TEXT, settings TEXT NOT NULL,
        title TEXT, preview TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, turn TEXT, state TEXT NOT NULL) STRICT;`;
    this.#db.exec(`PRAGMA journal_mode = WAL; ${table('sessions')}`);
    // Before 0.2 every session had a lease, and nobody wrote down who gave it.
    if (!this.#db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'lessor')) {
      const old = ['session', ...COLUMNS.filter(c => c !== 'lessor')].join();
      this.#db.exec(`BEGIN; ${table('sessions_new')} INSERT INTO sessions_new(${old}) SELECT ${old} FROM sessions ORDER BY rowid;
        DROP TABLE sessions; ALTER TABLE sessions_new RENAME TO sessions; COMMIT;`);
    }
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS cut(session TEXT NOT NULL, turn TEXT NOT NULL, PRIMARY KEY(session, turn)) STRICT;
      CREATE INDEX IF NOT EXISTS by_owner ON sessions(owner); CREATE INDEX IF NOT EXISTS by_lease ON sessions(lease);
      CREATE INDEX IF NOT EXISTS by_use ON sessions(updatedAt, session);`);
  }
  #row(r) { return r ? {...r, settings: JSON.parse(r.settings), state: JSON.parse(r.state)} : null; }

  add({session, ...fields}) {
    const now = Date.now();
    const row = {owner: null, lessor: null, mcpLease: null, settings: {}, title: null, preview: null, createdAt: now, updatedAt: now, turn: null, state: {}, ...fields};
    this.#db.prepare(`INSERT INTO sessions(session, ${COLUMNS.join()}) VALUES(?${', ?'.repeat(COLUMNS.length)})`).run(session, ...COLUMNS.map(k => encode([k, row[k]])));
  }
  /** @returns {Row | null} */
  get(session) { return this.#row(this.#db.prepare('SELECT * FROM sessions WHERE session = ?').get(session)); }
  update(session, patch) {
    const fields = Object.entries(patch);
    for (const [k] of fields) if (!COLUMNS.includes(k)) throw new Error(`Unknown field of a session: ${k}`);
    if (fields.length) this.#db.prepare(`UPDATE sessions SET ${fields.map(([k]) => `${k} = ?`)} WHERE session = ?`).run(...fields.map(encode), session);
  }
  /** One page, the last used first. Without owner: the sessions of every profile. callers: only those that belong to each of them. */
  list({owner, callers, search, cursor, limit = 20}) {
    let after = null;
    if (cursor !== undefined) {
      try { after = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { /* refused below */ }
      if (!Array.isArray(after) || !Number.isInteger(after[0]) || typeof after[1] !== 'string') throw new MethodError('agent.invalid_cursor', 'The cursor is not from this list');
    }
    const where = [], values = [];
    if (owner !== undefined) { where.push('owner IS ?'); values.push(owner); }
    if (callers) { where.push(callers.length ? callers.map(() => 'lessor = ?').join(' AND ') : 'FALSE'); values.push(...callers); }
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
  /** The sessions without a lease that nobody has used since. */
  unbound(before) { return this.#db.prepare('SELECT * FROM sessions WHERE lease IS NULL AND turn IS NULL AND updatedAt < ? ORDER BY rowid').all(before).map(r => this.#row(r)); }
  /** The leases that gave a session to somebody not known yet. */
  unknown() { return this.#db.prepare('SELECT DISTINCT lease FROM sessions WHERE lease IS NOT NULL AND lessor IS NULL').all().map(r => r.lease); }
  learn(lease, lessor) { this.#db.prepare('UPDATE sessions SET lessor = ? WHERE lease = ?').run(lessor, lease); }
  /** The sessions of one lease and one owner, the last used first; with null as the lease, the unbound ones. */
  of({lease, owner}) { return this.#db.prepare('SELECT * FROM sessions WHERE lease IS ? AND owner IS ? ORDER BY updatedAt DESC, session DESC').all(lease, owner).map(r => this.#row(r)); }
  leases() { return this.#db.prepare('SELECT lease FROM sessions WHERE lease IS NOT NULL UNION SELECT owner FROM sessions WHERE owner IS NOT NULL').all().map(r => r.lease); }
  close() { this.#db.close(); }
}

/**
 * The row, when the caller may know of it; a session of somebody else looks like a missing one.
 * @param {Row | null} row
 * @param {{lease?: string | null, callers?: string[]}} call lease: of the profile that asks; callers: from callersOf(), the session must belong to each
 */
export function visible(row, {lease, callers}) {
  if (!row || (lease && row.owner !== lease) || (callers && !(callers.length && callers.every(c => c === row.lessor)))) throw new MethodError('agent.session_not_found', 'No such session');
  return row;
}

/** At the start, before anything is published: finds out whose the sessions of an older index are. */
export async function learnLessors(runtime, index) {
  await Promise.all(index.unknown().map(async lease => { try { index.learn(lease, (await runtime.call(lease, '$.node.get')).parentId); } catch { /* the sweep removes it, or the next start asks again */ } }));
}

/** At the start: removes the sessions whose lease was deleted while the APP was down. A suspended lease keeps them. */
export async function sweepLeases(runtime, index, remove) {
  await Promise.all(index.leases().map(async lease => {
    try { await runtime.call(lease, '$.lease.get'); } catch (e) {
      if (e.code === 'pappai.not_found') for (const row of index.byLease(lease)) await remove(row);
    }
  }));
}
