// What the form of a terminal method asks its APP: the sessions, the leases of the caller, a folder, and the program itself.
import { spawn } from 'node:child_process';
import { callersOf, checkLease } from './lease.mjs';
import { MethodError } from './runtime.mjs';

// $1...: folders, the wanted first. $HOME is that of the lessor.
const FIND = 'for d in "$@" "$HOME"; do case $d in /*) cd -- "$d" 2>/dev/null && printf %s "$d" && exit;; esac; done; exit 1';
/** The first of the folders, or the home of the lessor, that a process with this lease can enter; null when none. */
export const findFolder = (lease, folders) => new Promise(resolve => {
  const child = spawn('pappai', ['--as', lease, 'run', '/bin/sh', '-c', FIND, 'sh', ...folders], {stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000});
  const out = [];
  child.stdout.on('data', d => out.push(d));
  child.on('error', () => resolve(null));
  child.on('close', code => resolve(code === 0 ? Buffer.concat(out).toString() : null));
});

const badFolder = message => new MethodError('invalid_input', message, {path: '/cwd'});

/**
 * @param {object} options
 * @param {{call: Function, discover(): Promise<{nodes: object[]}>}} options.runtime
 * @param {string} options.self
 * @param {object} options.call the call of the method; its `lent` is the lease of the window
 * @param {string} options.title of the agent
 * @param {() => string | undefined} options.cwd the folder of the configuration
 * @param {() => boolean} options.passes this APP is a profile and passes the leases on; that may change while the form is open
 * @param {{list(page: object): Promise<object>, remove(session: string): Promise<any>, open(what: object): Promise<object>}} options.account
 *   open gets {session, cwd?, windowLease?} or {userLease | windowLease, settings}
 */
export async function createVisit({runtime, self, call, title, cwd: usual, passes, account, find = findFolder}) {
  const problemOf = data => data.suspended ? 'It is suspended' : !data.exec ? 'It does not let the agent run programs' : passes() && !data.delegate ? 'It does not allow this APP to pass it on (delegate)' : undefined;
  const lent = call.lent ?? null;
  const problemOfLent = async () => lent && problemOf(await runtime.call(lent, '$.lease.get'));
  /** What the call lends, as of now: null, or {problem?}. */
  const lends = async () => { const problem = await problemOfLent(); return lent && {...(problem ? {problem} : {})}; };
  const windowLease = async () => {
    if (!lent) throw new MethodError('lease_required', 'A session without a lease of its own works only with what the call lends: start this method with your permissions', {path: '/lease'});
    const lentProblem = await problemOfLent();
    if (lentProblem) throw new MethodError('lease_required', `What the call lends is not enough: ${lentProblem.charAt(0).toLowerCase()}${lentProblem.slice(1)}`, {path: '/lease'});
    return lent;
  };
  const own = lease => checkLease(runtime, {lease, call, self, delegate: passes()});
  /** Leases and the names of their lessors, as this APP sees them. */
  const nodes = async () => new Map((await runtime.discover()).nodes.map(n => [n.id, n]));
  const enter = async (lease, cwd) => {
    if (!cwd?.startsWith('/')) throw badFolder('Give the whole path of the folder');
    if (await find(lease, [cwd]) !== cwd) throw badFolder('The lease does not open this folder, or it does not exist');
  };

  /** The lease of the window for a new session in this folder. */
  const place = async cwd => { const works = await windowLease(); await enter(works, cwd); return works; };

  return {
    place,
    form: {title, self, lent: await lends()},
    lends,
    async list(page) {
      const [{sessions, cursor}, seen] = await Promise.all([account.list(page), nodes()]);
      return {sessions: sessions.map(({lease, ...s}) => ({...s, lease: lease ? {id: lease, name: seen.get(lease)?.name ?? null, lessorName: seen.get(seen.get(lease)?.parentId)?.name ?? null} : null})), ...(cursor ? {cursor} : {})};
    },
    async leases() {
      const callers = callersOf(call), seen = [...(await nodes()).values()].filter(n => n.type === 'lease' && callers.every(c => c === n.parentId));
      const read = await Promise.all(seen.map(async ({id, name}) => {
        try {
          const data = await runtime.call(id, '$.lease.get'), problem = problemOf(data);
          return data.to.includes(self) && id !== lent ? [{id, name, ...(problem ? {problem} : {})}] : [];
        } catch { return []; /* closed since */ }
      }));
      return read.flat();
    },
    /** With what to fill in the folder: cwd, that of the configuration, the home of the lessor, /tmp. */
    async folder({lease, cwd}) {
      if (lease) await own(lease).catch(e => { if (e.code === 'permission_denied') throw e; });
      const works = lease ?? (await problemOfLent() ? null : lent);
      return {cwd: works && await find(works, [cwd, usual()].filter(Boolean)) || '/tmp'};
    },
    remove: async ({session}) => { await account.remove(session); return {}; },
    /** cwd of an old session is only for one without a lease of its own. */
    async open({session, lease, cwd, instructions}) {
      if (session !== undefined) {
        if (cwd === undefined) return account.open({session});
        return account.open({session, cwd, windowLease: await place(cwd)});
      }
      if (lent && lease) throw new MethodError('invalid_input', 'A new session works with what the call lends', {path: '/lease'});
      if (!lent && !lease) throw new MethodError('lease_required', 'Choose a lease for the new session', {path: '/lease'});
      if (lease) await own(lease);
      const works = lease ?? await windowLease();
      await enter(works, cwd);
      return account.open({...(lease ? {userLease: lease} : {windowLease: works}), settings: {cwd, ...(instructions?.trim() ? {instructions} : {})}});
    },
  };
}
