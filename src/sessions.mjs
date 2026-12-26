// Which session belongs to which lease. The history itself stays with the provider.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MethodError } from './runtime.mjs';

const COLUMNS = ['owner', 'lease', 'mcpLease'];

/** @typedef {{session: string, owner: string | null, lease: string, mcpLease: string | null, settings: object}} Row
 *  owner: the lease of the profile that made the session; null for one made in this APP */

export class SessionIndex {
  #db;
  constructor(file) {
    mkdirSync(dirname(file), {recursive: true, mode: 0o700});
    this.#db = new DatabaseSync(file);
    this.#db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions(session TEXT PRIMARY KEY, owner TEXT, lease TEXT NOT NULL, mcpLease TEXT, settings TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS by_owner ON sessions(owner); CREATE INDEX IF NOT EXISTS by_lease ON sessions(lease);`);
  }
  #row(r) { return r ? {...r, settings: JSON.parse(r.settings)} : null; }

  add({session, owner = null, lease, mcpLease = null, settings = {}}) {
    this.#db.prepare('INSERT INTO sessions(session, owner, lease, mcpLease, settings) VALUES(?, ?, ?, ?, ?)').run(session, owner, lease, mcpLease, JSON.stringify(settings));
  }
  /** @returns {Row | null} */
  get(session) { return this.#row(this.#db.prepare('SELECT * FROM sessions WHERE session = ?').get(session)); }
  update(session, patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k !== 'settings' && !COLUMNS.includes(k)) throw new Error(`Unknown field of a session: ${k}`);
      this.#db.prepare(`UPDATE sessions SET ${k} = ? WHERE session = ?`).run(k === 'settings' ? JSON.stringify(v) : v, session);
    }
  }
  remove(session) { this.#db.prepare('DELETE FROM sessions WHERE session = ?').run(session); }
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
