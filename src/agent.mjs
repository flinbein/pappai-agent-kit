// An agent APP: agent.* for its users and account.* for the profiles of its account. The provider supplies a backend with
// the account and its sessions; a profile has none and works through the lease of the main APP.
import { connect } from 'node:net';
import { checkAccount, McpLease } from './access.mjs';
import { createCenter } from './center.mjs';
import { parseSize, sessionSettings } from './config.mjs';
import { callersOf, checkLease } from './lease.mjs';
import { MethodError, createPeer } from './runtime.mjs';
import { visible } from './sessions.mjs';
import { createSources } from './source.mjs';
import { callStreams as startCall, readPackage, writePackage } from './transfer.mjs';
import { createVisit } from './visit.mjs';

// The input travels in one line of the protocol, 16 MiB.
const INPUT_LIMIT = 4 * 2 ** 20;
const LOADS = new Set(['session.create', 'session.send', 'session.run', 'session.fork', 'session.compact', 'session.handoff', 'session.import', 'execute', 'terminal']);
// These may run for long: each gets a connection of its own, whose end cancels them.
const RELEASE_MS = 15_000;
const LONG = new Set(['session.send', 'session.run', 'session.compact', 'session.handoff', 'execute']);
const NEUTRAL = {project: {instructions: true, skills: true}, skills: []};
/** For a provider whose sessions are either at work or open in a window. */
export const inUse = () => new MethodError('agent.session_in_use', 'This session is open in a terminal. Try again when it is closed there');
const HINTS = {lease_missing: 'The lease does not exist or was not given to this APP', lease_suspended: 'The lease is suspended', main_unreachable: 'The main APP is stopped or does not answer'};
const permission = rule => `This APP, and every team above it that limits permissions, needs ${JSON.stringify(rule)}`;

export async function connectLease(lease, onMessage, socketPath = '/run/pappai/rpc.sock') {
  const peer = createPeer(connect(socketPath), onMessage);
  try { await peer.request('as', {node: lease}); } catch (e) { peer.close(); throw e; }
  return peer;
}

async function readInput(input, {call, stdin}) {
  if (input.input !== undefined) return input.input;
  if (!call.streams?.stdin) throw new MethodError('invalid_input', 'Give the message in `input` or on stdin', {path: '/input'});
  const parts = [];
  let size = 0;
  for await (const part of await stdin()) {
    if ((size += part.length) > INPUT_LIMIT) throw new MethodError('agent.input_too_large', 'The input is larger than 4 MiB; put it into a file that the lease opens');
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts).toString();
}
async function answerText(output, {call, stdout}) {
  if (!call.streams?.stdout) return {output};
  const stream = await stdout();
  await new Promise((resolve, reject) => { stream.once('error', reject); stream.end(typeof output === 'string' ? output : JSON.stringify(output), resolve); });
  return {};
}

/**
 * @param {object} options
 * @param {{call: Function, publish: Function, check(action: object): Promise<boolean>}} options.runtime
 * @param {string} options.self the node ID of this APP
 * @param {import('./config.mjs').ConfigStore} options.config
 * @param {{name: string, title: string, version: string, imagegen?: boolean, exclusive?: boolean, keys?: boolean}} options.provider imagegen: its sessions can draw when the configuration allows it;
 *   keys: its accounts may sign in with a key;
 *   exclusive: a session is either at work through the methods or open in one window
 * @param {(what: {provider: object, key: string}) => Promise<object[]>} [options.keyModels] what an account of this provider could choose from, as agent.models
 * @param {(lease: string, folders: string[]) => Promise<string | null>} [options.findFolder] of visit.mjs, for tests
 * @param {(publish: (of: {owner: string | null, lessor: string | null}, name: string, data: object) => void, limits: () => {maxSessionSize: number, maxActiveTurns: number, unboundDays: number}, more: {provider?: object}) => Promise<object>} options.startBackend
 *   provider: that of the configuration;
 *   gives {status(), index, reads: {list, get, history, turn}, sessions, openTerminal?({row, access, lent?, cwd?}), account?: {signIn, status(), start(), cancel(), logout()}, models?(), stop({finish})};
 *   transfer?: {formats(): {gives, takes}, describe(row): Promise<{formats, turns, tokens?, window?}>, read(row, format): Promise<AsyncIterable<object>>}, whose return() closes what it reads (closing() in transfer.mjs): how its sessions go to
 *   other APPs, see transfer.mjs; read() gives the session as it is when it returns; sessions.import() takes what create() does and {head, lines};
 *   reconfigure?(provider): for an APP that can work with another provider;
 *   accounts?: Accounts of accounts.mjs, for an APP with several; `account` is the one in use;
 *   account.signIn: null, or {url, userCode, expiresAt} while a sign-in waits, or {error} after one that failed; finish: the turns end now, because this APP goes on without the account
 */
export function createAgent({runtime, self, config, provider, startBackend, keyModels, connectLease: open = connectLease, findFolder, callStreams = startCall, answerMs, delays = [250, 1000, 5000, 15000], log = m => console.error(m)}) {
  const mcpLease = new McpLease(runtime, self);
  let backend = null, link = null, stopped = false;
  const settings = () => config.get().config;
  const mode = () => settings().account === 'self' ? 'self' : settings().account ? 'lease' : null;

  // ---- The account of this APP

  const limits = () => { const {maxSessionSize = '200MB', maxActiveTurns = 4, unboundDays = 30} = settings().limits ?? {}; return {maxSessionSize: parseSize(maxSessionSize), maxActiveTurns, unboundDays: mode() === 'self' ? unboundDays : Infinity}; };
  let refused = false;
  const publish = (event, data, options) => runtime.publish(event, data, options).catch(e => { if (!refused) log(`${event} was not published: ${e.code}`); refused = true; });
  // What an agent answered is in the events too: they go to the owner of the session and the leases of the owner.
  const publishTo = (lessor, name, data) => publish(`agent.${name}`, data, {to: [lessor, `${lessor}/*`]});
  const publishFor = ({owner, lessor}, name, data) => { if (lessor) void (owner === null ? publishTo(lessor, name, data) : publish(`account.${name}`, {...data, lessor}, {to: owner})); };
  /** The other provider of the backend that runs, as text. */
  let ran;
  const local = () => {
    if (backend) return backend;
    const {provider} = settings();
    ran = JSON.stringify(provider);
    return backend = startBackend(publishFor, limits, {provider}).catch(e => { backend = null; throw e; });
  };
  const stopLocal = async () => { const old = backend; backend = null; if (old) await (await old).stop({finish: !stopped}); };

  // ---- The account of another APP

  const unconfigured = () => new MethodError('unconfigured', 'This APP has no account yet: sign in, or set `account` with agent.config.set');
  const accountError = (state, hint = HINTS[state]) => new MethodError('account_unavailable', `The account is not available: ${state}. ${hint}`, {state, hint});
  const stateOf = e => ({'pappai.not_found': 'lease_missing', 'pappai.permission_denied': 'lease_missing', 'pappai.lease_revoked': 'lease_missing', 'pappai.invalid_input': 'lease_missing'})[e.code] ?? 'main_unreachable';
  /** The lease of the main APP: {main} or {state} when it cannot be used. */
  async function readLease1(lease) {
    try {
      const [node, data] = await Promise.all([runtime.call(lease, '$.node.get'), runtime.call(lease, '$.lease.get')]);
      if (node.type !== 'lease' || !data.to.includes(self)) return {state: 'lease_missing'};
      return data.suspended ? {main: node.parentId, state: 'lease_suspended'} : {main: node.parentId};
    } catch (e) { return {state: stateOf(e)}; }
  }

  /** Keeps a connection through the lease: calls go over it, and events of the account come in. */
  class Link {
    #timer; #attempt = 0; #opening = null; #peer = null; #closed = false;
    constructor(lease) { this.lease = lease; this.main = null; }
    get peer() { return this.#opening ??= this.#open(); }
    async #open() {
      const {main, state} = await readLease1(this.lease);
      if (state) { this.#opening = null; throw accountError(state); }
      this.main = main;
      try {
        const peer = this.#peer = await open(this.lease, m => this.#heard(m));
        if (this.#closed) { peer.close(); throw accountError('main_unreachable'); }
        void peer.closed.then(() => { if (this.#peer === peer) { this.#peer = null; this.#opening = null; this.#again(); } });
        // The methods of every provider have the same names. An APP that cannot tell its own yet is not refused.
        const other = await peer.request('call', {node: main, method: 'account.status', input: {}}).then(s => s.provider ?? provider.name, () => provider.name);
        if (other !== provider.name) throw accountError('wrong_provider', `This is an account of ${other}, and this APP needs one of ${provider.name}`);
        await peer.request('subscriptions.add', {subscriptions: [{id: 'account', node: main}]});
        this.#attempt = 0;
        return peer;
      } catch (e) { this.#opening = null; this.#drop(); throw e.code === 'account_unavailable' ? e : accountError(stateOf(e)); }
    }
    #heard(m) {
      if (m.method !== '$.event' || m.params.from !== this.main) return;
      const {name, data} = m.params;
      if (name === 'agent.status.changed') void statusChanged(); else if (name.startsWith('account.')) { const {lessor, ...rest} = data; void publishTo(lessor, name.slice('account.'.length), rest); }
    }
    #drop() { const peer = this.#peer; this.#peer = null; peer?.close(); }
    #again() {
      if (this.#closed) return;
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.keep(), delays[Math.min(this.#attempt++, delays.length - 1)]);
      this.#timer.unref();
    }
    /** Opens the connection and holds it. */
    async keep() { try { await this.peer; } catch { this.#again(); } }
    async call(method, input, signal) {
      const peer = await this.peer, params = {node: this.main, method, input};
      const request = async p => { try { return await p.request('call', params); } catch (e) {
        if (['closed', 'pappai.lease_suspended', 'pappai.app_stopped'].includes(e.code)) throw accountError((await readLease1(this.lease)).state ?? 'main_unreachable');
        // The answer of the main APP is the answer of this one.
        throw new MethodError(e.code, e.message, e.data);
      } };
      if (!signal) return request(peer);
      const own = await open(this.lease, () => {}).catch(e => { throw accountError(stateOf(e)); });
      const stop = () => own.close();
      signal.addEventListener('abort', stop, {once: true});
      if (signal.aborted) stop();
      try { return await request(own); } finally { signal.removeEventListener('abort', stop); own.close(); }
    }
    close() { this.#closed = true; clearTimeout(this.#timer); this.#peer?.close(); }
  }

  const named = async (rule, run) => { try { return await run(); } catch (e) { if (e.code === 'pappai.permission_denied') throw new MethodError('permission_denied', permission(rule)); throw e; } };

  /** The input of account.* for agent.* of a profile: the leases and connections that the profile adds. */
  async function forMain(name, {lease, settings: given, input: _, ...input}, ctx, text) {
    await link.peer;
    const {main} = link, {mcp, pappai, imagegen, defaults: {strict, ...defaults}} = settings();
    const body = {...input, ...(text !== undefined ? {input: text} : {})};
    if (lease !== undefined) {
      const {to} = await checkLease(runtime, {lease, call: ctx.call, self, delegate: true});
      if (!to.includes(main)) await named({node: main, lease: true}, () => runtime.call(lease, '$.lease.holders.add', {node: main}));
      body.userLease = lease;
    }
    const fresh = name === 'session.create' || name === 'session.import';
    if (name.startsWith('session.') && !fresh) body.callers = callersOf(ctx.call);
    if (fresh || name === 'execute' || name === 'terminal' && input.session === undefined) { body.settings = sessionSettings(defaults, given); body.strict = input.strict ?? strict; } else if (given !== undefined) body.settings = given;
    if (LOADS.has(name)) {
      const own = await named({node: main, lease: true}, () => mcpLease.ensure({main, mcp}));
      Object.assign(body, {mcp, pappai, ...draws(imagegen), ...(own ? {mcpLease: own} : {})});
    }
    return body;
  }

  /** agent.* of a profile: the same method of the account. */
  const remote = async (name, input, ctx, text) => link.call(`account.${name}`, await forMain(name, input, ctx, text), LONG.has(name) ? ctx.signal : undefined);
  /** The same with the streams of the call. */
  async function remoteStreams(name, body, {signal}, streams) {
    try { return await callStreams(link.lease, link.main, `account.${name}`, body, {...streams, signal}); } catch (e) {
      if (['closed', 'pappai.lease_suspended', 'pappai.app_stopped'].includes(e.code)) throw accountError((await readLease1(link.lease)).state ?? 'main_unreachable');
      throw new MethodError(e.code, e.message, e.data);
    }
  }

  // ---- Methods

  // Another provider has no images for Codex.
  const draws = imagegen => provider.imagegen ? {imagegen: imagegen && !settings().provider} : {};
  const checkProfile = async ({call}, leases = {}) => {
    if (mode() !== 'self') throw new MethodError('account_not_local', 'This APP has no account of its own');
    return checkAccount(runtime, {call, ...leases, self});
  };

  const asProfile = ({call}) => {
    if (mode() !== 'self') throw new MethodError('account_not_local', 'This APP has no account of its own');
    if (!call.lease) throw new MethodError('permission_denied', 'These methods work only through the lease of a profile');
  };

  const accessOf = (row, direct, access) => direct && row.owner !== null ? row.state.access ?? {...access, mcpLease: null, mcp: []} : access;

  /** A window of the provider's own program on a session, or on a new one. lent: the lease of the window, for sessions without their own. */
  async function window({session, lease, lent, cwd, settings}, who) {
    const backend = await local(), {index, sessions} = backend;
    const fresh = session === undefined;
    if (fresh) ({session} = await serve('session.create', {lease, lent, settings}, who));
    const row = visible(index.get(session), {lease: who.owner});
    if (!row.lease && !lent) throw new MethodError('lease_required', 'This session has no lease of its own: start the method with your permissions');
    try {
      const {warnings = [], ...opened} = await backend.openTerminal({row, access: accessOf(row, who.owner === null, who.access), ...(row.lease ? {} : {lent, cwd})});
      const missing = (row.state.mcp ?? []).filter(m => !m.ok).map(({node, error}) => `The MCP connection ${node} is not available: ${error.hint ?? error.code}`);
      return {...opened, warnings: [...missing, ...warnings], ...(fresh ? {discard: () => sessions.delete(row)} : {})};
    } catch (e) { if (fresh) await sessions.delete(row).catch(() => {}); throw e; }
  }

  /** The sessions for the form of a terminal: all of this APP, or all of this profile. */
  const accountHere = call => {
    const {mcp, pappai, imagegen, defaults: {strict, ...defaults}} = settings();
    const who = {owner: null, lessor: call.from, access: {mcpLease: null, mcp, pappai, ...draws(imagegen)}, strict, defaults};
    return {
      list: page => serve('session.list', {...page, leases: true}, who),
      remove: session => serve('session.delete', {session}, who),
      interrupt: session => serve('session.interrupt', {session}, who),
      open: ({userLease, windowLease, ...what}) => window({...what, lease: userLease, lent: windowLease}, who),
      take: ({stream, lease, settings: given}, signal) => serve('session.import', {stream: async () => stream, lent: lease, settings: given}, {...who, signal}),
    };
  };
  /** The program has ended here, and the main APP may still read what it left, or delete the session with its lease. */
  async function released(session) {
    if (!provider.exclusive || session === undefined) return;
    for (const end = Date.now() + RELEASE_MS; Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
      const got = await link?.call('account.session.get', {session, callers: null}).catch(() => null);
      if (!got?.window) return;
    }
  }
  const accountThere = call => ({
    list: page => link.call('account.session.list', {...page, callers: null}),
    remove: session => link.call('account.session.delete', {session, callers: null}),
    interrupt: session => link.call('account.session.interrupt', {session, callers: null}),
    async take({stream, lease, settings: given}, signal) {
      const {userLease: windowLease, ...body} = await forMain('session.import', {lease, settings: given}, {call});
      return remoteStreams('session.import', {...body, windowLease}, {signal}, {stdin: stream});
    },
    async open({session, cwd, userLease, windowLease, settings: given}) {
      // The program of the main APP writes its errors to the terminal; these reach the form.
      if (session !== undefined) {
        const {turn, window: open} = await link.call('account.session.get', {session, callers: null});
        if (provider.exclusive && open) throw inUse();
        if (provider.exclusive && turn?.state === 'working') throw new MethodError('agent.busy', 'A turn is running', {turn: turn.id});
      }
      const {userLease: lease, ...body} = await forMain('terminal', {session, cwd, lease: userLease ?? windowLease, settings: given}, {call});
      if (lease) body[userLease ? 'userLease' : 'windowLease'] = lease;
      return {command: 'pappai', args: ['--as', link.lease, 'call', link.main, 'account.terminal', JSON.stringify(body), '--tty'], close: () => released(session)};
    },
  });

  /** A call on a terminal: {open}, and for a form also what it asks. */
  async function terminal(method, input, {call}) {
    if (method !== 'account.terminal') {
      // The form opens without an account too, since it is where one signs in, and the account may change while it is open.
      const now = () => {
        if (stopped) throw accountError('main_unreachable');
        if (!mode()) throw unconfigured();
        if (mode() === 'self') return accountHere(call);
        if (!link) throw accountError('main_unreachable');
        return accountThere(call);
      };
      const visit = await createVisit({runtime, self, call, title: provider.title, cwd: () => settings().defaults.cwd, passes: () => mode() === 'lease',
        account: {list: async x => now().list(x), remove: async x => now().remove(x), open: async x => now().open(x)}, ...(findFolder ? {find: findFolder} : {})});
      const center = createCenter({runtime, self, call, title: provider.title, connect: open, lent: visit.lends, agent: central});
      const sources = createSources({self, lent: call.lent ?? null, connect: open, nodes: center.nodes, status, place: visit.place, take: async (...x) => now().take(...x), callStreams, ...(answerMs ? {waitMs: answerMs} : {})});
      return {...center, ...sources, ...visit,
        interrupt: async ({session}) => { await now().interrupt(session); return {}; },
        open: what => what.signIn ? signInWindow(what.login) : visit.open(what)};
    }
    const {userLease, windowLease, mcpLease: own, mcp = [], pappai = false, imagegen = false, strict = false, ...what} = input;
    if (userLease !== undefined && windowLease !== undefined) throw new MethodError('invalid_input', 'Give `userLease` or `windowLease`', {path: '/windowLease'});
    const user = await checkProfile({call}, {userLease: userLease ?? windowLease, mcpLease: own});
    if (mcp.length && !own) throw new MethodError('permission_denied', 'The connections in `mcp` need `mcpLease`');
    if (what.session === undefined && !user) throw new MethodError('lease_required', 'A new session needs `userLease` or `windowLease`', {path: '/userLease'});
    return {open: () => window({...what, lease: userLease, lent: windowLease}, {owner: call.lease, lessor: user?.lessor, access: {mcpLease: own ?? null, mcp, pappai, ...draws(imagegen)}, strict, defaults: NEUTRAL})};
  }

  const cannotTravel = () => new MethodError('not_supported', 'The sessions of this APP cannot go to another one');
  const noFormat = (format, known) => new MethodError('format_not_supported', `The format ${JSON.stringify(format.slice(0, 80))} is not supported here. Known: ${known.join(', ') || 'none'}`, {formats: known});
  /** What the session can be exported as, or with a format {head, lines}. */
  async function exported(row, format) {
    const {index, reads, transfer} = await local();
    if (!transfer) throw cannotTravel();
    const atRest = async () => {
      if (provider.exclusive && (await reads.get(row)).window) throw inUse();
      const {turn} = index.get(row.session) ?? row;
      if (turn) throw new MethodError('agent.busy', 'A turn is running', {turn});
    };
    await atRest();
    const {turns, ...told} = await transfer.describe(row);
    if (format === undefined) return told;
    if (!told.formats.some(f => f.format === format)) throw noFormat(format, told.formats.map(f => f.format));
    const lines = await transfer.read(row, format);
    // Half a turn would be in it.
    try { await atRest(); } catch (e) { await lines.return?.(); throw e; }
    return {head: {format, agent: provider.name, title: row.title, turns}, lines};
  }

  /** One method on the backend. who: whose sessions it sees, what it adds to them. */
  async function serve(name, {input, lease, lent, session, ...rest}, {owner, lessor, callers, access, strict, defaults, signal}) {
    const {index, reads, sessions} = await local();
    const direct = owner === null;
    if (name === 'execute') return sessions.execute({input, lease, settings: sessionSettings(defaults, rest.settings), access, strict, resultSchema: rest.resultSchema, signal});
    if (name === 'session.create') return sessions.create({owner, lessor, lease, ...(lent ? {lent} : {}), title: rest.title, settings: sessionSettings(defaults, rest.settings), access, strict});
    if (name === 'session.import') {
      const {transfer} = await local(), {stream, ...what} = rest;
      if (!transfer) throw cannotTravel();
      const {head, lines} = await readPackage(await stream(), {limit: limits().maxSessionSize});
      try {
        if (!transfer.formats().takes.includes(head.format)) throw noFormat(head.format, transfer.formats().takes);
        const made = await sessions.import({owner, lessor, lease, ...(lent ? {lent} : {}), title: what.title ?? head.title, settings: sessionSettings(defaults, what.settings), access, strict, head, lines, signal});
        if (signal?.aborted) {
          // Nobody would learn its ID.
          await sessions.delete(index.get(made.session));
          throw new MethodError('pappai.cancelled', 'The caller has gone');
        }
        return {...made, format: head.format};
      } finally { await lines.return(); }
    }
    if (name === 'session.list') return reads.list({...rest, callers, ...(direct ? {} : {owner})});
    const row = visible(index.get(session), {lease: owner, callers});
    // Somebody who calls the main APP goes on with a profile's session as the profile left it.
    const own = accessOf(row, direct, access);
    switch (name) {
      case 'session.get': return reads.get(row);
      case 'session.history': return reads.history(row, rest);
      case 'session.turn.get': return reads.turn(row, rest.turn);
      case 'session.send': return sessions.send(row, {input, ...rest, access: own, signal});
      case 'session.run': return sessions.run(row, {input, ...rest, access: own, signal});
      case 'session.fork': return sessions.fork(row, {...rest, access: own});
      case 'session.compact': return sessions.compact(row, {access: own, signal});
      case 'session.handoff': return {output: await sessions.handoff(row, {signal})};
      case 'session.export': return exported(row, rest.format);
      case 'session.interrupt': await sessions.interrupt(row); return {};
      case 'session.rename': await sessions.rename(row, rest.title); return {};
      case 'session.settings.set': await sessions.set(row, rest.settings); return {};
      case 'session.delete': await sessions.delete(row); return {};
      default: throw new MethodError('unknown_method', `No method ${name}`);
    }
  }

  const TEXT_IN = new Set(['session.send', 'session.run', 'execute']), TEXT_OUT = new Set(['session.handoff', 'execute']);
  const needsStdout = ({format}, {call}) => { if (format !== undefined && !call.streams?.stdout) throw new MethodError('invalid_input', 'The session is written to stdout: take it from there', {path: '/format'}); };
  const deliver = async (result, ctx) => { if (!result.lines) return result; try { await writePackage(await ctx.stdout(), result.head, result.lines); } finally { await result.lines.return?.(); } return {}; };
  const user = name => async (input, ctx) => {
    if (!mode()) throw unconfigured();
    if (name === 'session.export') needsStdout(input, ctx);
    if (mode() === 'lease' && (name === 'session.import' || name === 'session.export' && input.format !== undefined)) {
      const body = await forMain(name, input, ctx);
      return remoteStreams(name, body, ctx, name === 'session.import' ? {stdin: await ctx.stdin()} : {stdout: await ctx.stdout()});
    }
    const text = TEXT_IN.has(name) ? await readInput(input, ctx) : undefined;
    let result;
    if (mode() === 'lease') result = await remote(name, input, ctx, text);
    else {
      if (input.lease !== undefined) await checkLease(runtime, {lease: input.lease, call: ctx.call, self});
      const {mcp, pappai, imagegen, defaults: {strict, ...defaults}} = settings();
      result = await serve(name, {...input, ...(text !== undefined ? {input: text} : {}), ...(name === 'session.import' ? {stream: ctx.stdin} : {})}, {owner: null, lessor: ctx.call.from, callers: callersOf(ctx.call), access: {mcpLease: null, mcp, pappai, ...draws(imagegen)}, strict: input.strict ?? strict, defaults, signal: ctx.signal});
    }
    return TEXT_OUT.has(name) ? answerText(result.output, ctx) : name === 'session.export' ? deliver(result, ctx) : result;
  };
  const account = name => async ({userLease, windowLease, mcpLease: given, mcp = [], pappai = false, imagegen = false, strict = false, callers, ...input}, ctx) => {
    if (name === 'session.import' && (userLease === undefined) === (windowLease === undefined)) throw new MethodError('invalid_input', 'Give `userLease` or `windowLease`', {path: '/userLease'});
    const user = await checkProfile(ctx, {userLease: userLease ?? windowLease, mcpLease: given});
    // Without the lease the connections would be opened with the rights of this APP.
    if (mcp.length && !given) throw new MethodError('permission_denied', 'The connections in `mcp` need `mcpLease`');
    const text = TEXT_IN.has(name) ? await readInput(input, ctx) : undefined;
    if (name === 'session.export') needsStdout(input, ctx);
    const result = await serve(name, {...input, ...(name === 'session.import' ? {stream: ctx.stdin} : {}), ...(name === 'session.list' && callers === null ? {leases: true} : {}), ...(userLease !== undefined ? {lease: userLease} : {}), ...(windowLease !== undefined ? {lent: windowLease} : {}), ...(text !== undefined ? {input: text} : {})},
      {owner: ctx.call.lease, lessor: user?.lessor, callers: callers ?? undefined, access: {mcpLease: given ?? null, mcp, pappai, ...draws(imagegen)}, strict, defaults: NEUTRAL, signal: ctx.signal});
    return name === 'session.export' ? deliver(result, ctx) : result;
  };
  /** What the terminal shows: the sessions of everybody. */
  const everySession = {
    list: async (page, {call}) => {
      if (!mode()) throw unconfigured();
      return mode() === 'self' ? accountHere(call).list(page) : (await link.peer, accountThere(call).list(page));
    },
    export: async (input, ctx) => {
      if (!mode()) throw unconfigured();
      needsStdout(input, ctx);
      if (mode() === 'self') return deliver(await serve('session.export', input, {owner: null}), ctx);
      await link.peer;
      const body = {...input, callers: null};
      return input.format === undefined ? link.call('account.session.export', body) : remoteStreams('session.export', body, ctx, {stdout: await ctx.stdout()});
    },
  };

  // ---- State and configuration

  const service = () => { const {provider: own} = settings(); return own ? {service: own.name} : {}; };
  const formats = async () => { const {transfer} = await local(); return transfer ? {transfer: transfer.formats()} : {}; };
  async function accountState({account}) {
    if (!account) return {mode: null, state: 'unconfigured'};
    const read = async run => { try { const {version: _, provider: __, ...status} = await run(); return status; } catch (e) { const known = e.data?.state; return {state: known ?? 'error', ...(!known ? {hint: e.message} : HINTS[known] ? {} : {hint: e.data.hint})}; } };
    if (account === 'self') return {mode: 'self', ...await read(async () => ({...await (await local()).status(), ...await formats()})), ...service()};
    const {state} = await readLease1(account.lease);
    if (state) return {mode: 'lease', lease: account.lease, state};
    if (link?.lease === account.lease) return {mode: 'lease', lease: account.lease, ...await read(() => link.call('account.status', {}))};
    const trial = new Link(account.lease);
    try { return {mode: 'lease', lease: account.lease, ...await read(() => trial.call('account.status', {}))}; } finally { trial.close(); }
  }
  const mcpStates = mcp => Promise.all(mcp.map(async ({node, tools}) => {
    const allowed = await runtime.check({type: 'call', node, method: 'mcp.use', data: tools ? {tools} : {}}).catch(() => false);
    return allowed ? {node, state: 'ok'} : {node, state: 'permission_denied', hint: permission({node, methods: 'mcp.use'})};
  }));
  async function status() {
    const {config: c, version} = config.get();
    const [{transfer, ...state}, mcp] = await Promise.all([accountState(c), mcpStates(c.mcp)]);
    return {provider: {name: provider.name, version: provider.version, ...(c.provider ? {baseUrl: c.provider.baseUrl} : {})}, account: state, mcp, pappai: c.pappai, ...draws(c.imagegen && !state.service), ...(transfer ? {transfer} : {}), configVersion: version};
  }
  /** The rule that this APP lacks to use its account, or null. */
  async function accountRule({account: a}, main) {
    const [action, rule] = a === 'self' ? [{type: 'network'}, {network: true}] : main ? [{type: 'lease', node: main}, {node: main, lease: true}] : [];
    return !action || await runtime.check(action).catch(() => false) ? null : rule;
  }
  async function warningsOf(c) {
    const warnings = [], warn = (field, code, hint) => warnings.push({field, code, hint});
    if (typeof c.account === 'object') {
      const {main, state} = await readLease1(c.account.lease);
      if (state) warn('/account', state, HINTS[state]);
      else {
        const found = await accountState(c);
        if (HINTS[found.state]) warn('/account', found.state, HINTS[found.state]); else if (found.hint) warn('/account', found.state, found.hint);
        const lacks = await accountRule(c, main);
        if (lacks) warn('/account', 'permission_denied', permission(lacks));
      }
    } else { const lacks = await accountRule(c); if (lacks) warn('/account', 'permission_denied', permission(lacks)); }
    (await mcpStates(c.mcp)).forEach((m, i) => { if (m.state !== 'ok') warn(`/mcp/${i}`, m.state, m.hint); });
    return warnings;
  }
  async function statusChanged() { if (!stopped) await publish('agent.status.changed', {status: await status()}); }

  /** Starts what the configuration needs and stops the rest. */
  let applying = Promise.resolve();
  const apply = () => applying = applying.then(async () => {
    const {account: a, provider: own} = settings(), lease = typeof a === 'object' ? a.lease : null;
    if (backend && ran !== JSON.stringify(own)) {
      if (baseOf(ran && JSON.parse(ran)) !== baseOf(own)) await stopLocal();
      else { ran = JSON.stringify(own); await (await backend).reconfigure(own).catch(e => log(`the provider was not changed: ${e.message}`)); }
    }
    if (link && link.lease !== lease) { link.close(); link = null; }
    // An account that is only being signed in to stays while the rest of the configuration changes.
    if (lease && !link) { link = new Link(lease); await link.keep(); await stopLocal(); }
    if (a === 'self') await local().catch(e => log(`the account did not start: ${e.message}`));
  });

  const baseOf = own => own?.baseUrl ?? null;
  /** The sessions and the keys belong to one provider for good. A profile works with that of another APP. */
  async function keepProvider(next) {
    const {provider: own, account: a} = settings();
    if (baseOf(own) === baseOf(next.provider)) return;
    // A profile, and an APP without an account, may have some of their own from before.
    const {index, accounts} = await local();
    const sessions = index.list({limit: 1}).rows.length > 0, logins = accounts ? (await accounts.list()).accounts.length : 0;
    if (a !== 'self') await stopLocal();
    if (sessions || logins) throw new MethodError('provider_in_use', 'The sessions and the accounts of this APP belong to its present provider. Delete the sessions and sign out of all accounts first, or use another APP', {path: '/provider', sessions, accounts: logins});
  }
  /** What changes the provider and what adds a key take turns: a key must not end up at another provider than the one that has checked it. */
  let changing = Promise.resolve();
  const inTurn = run => (...input) => { const done = changing.then(() => run(...input)); changing = done.catch(() => {}); return done; };
  const setConfig = inTurn(async ({config: next, baseVersion, strict = false}) => {
    const checked = config.validate(next);
    await keepProvider(checked);
    const warnings = await warningsOf(checked);
    if (strict && warnings.length) throw new MethodError('invalid_config', warnings.map(w => `${w.field}: ${w.hint}`).join('; '), {warnings});
    const {version} = await config.set({config: next, baseVersion});
    await apply();
    void statusChanged();
    return {version, warnings};
  });
  const models = async () => ({models: await (await local()).models?.() ?? []});
  async function signedIn() {
    if (mode() !== 'self') { await config.set({config: c => ({...c, account: 'self'})}); await apply(); }
    await statusChanged();
  }

  /** The program of the provider where one signs in, for an account without start(). */
  async function signInWindow(login) {
    const {account: own, accounts} = await local();
    if (login !== undefined) {
      const {close, ...window} = await accounts.open(login);
      return {...window, close: async () => { await close?.(); await accounts.finish(login); }};
    }
    const {close, ...window} = await own.open();
    return {...window, close: async () => {
      await close?.();
      if ((await own.status()).state === 'ok') await signedIn(); else if (mode() !== 'self') await stopLocal();
    }};
  }

  /** The accounts of this APP. A profile, and an APP without an account, have none. */
  async function several() {
    if (mode() !== 'self') throw new MethodError('account_not_local', 'This APP has no account of its own');
    return (await local()).accounts;
  }
  /** Signs in beside the account in use, or in its place when nobody is signed in there. */
  async function addLogin({key, label, model, effort, ...input} = {}) {
    if (key !== undefined) return addKey({key, label, model, effort, ...input});
    if (settings().provider) throw new MethodError('key_required', `${settings().provider.name} needs a key: give \`key\` and \`model\``, {path: '/key'});
    if ([label, model, effort].some(x => x !== undefined)) throw new MethodError('invalid_input', '`label`, `model` and `effort` belong to a `key`', {path: '/key'});
    if (mode() !== 'self') return result(await (await local()).account.start());
    const added = await (await several()).login(input);
    if (!added.selected) return added;
    const {account: own} = await local();
    return {account: added.account, ...(own.start ? await own.start() : {window: true})};
  }
  /** Signs in with a key. In an APP that has no account of its own yet it becomes that. */
  const addKey = inTurn(async input => {
    const first = mode() !== 'self', {accounts, account: own} = await local();
    let done;
    try { done = await accounts.loginWithKey(JSON.parse(JSON.stringify(input))); } catch (e) { if (first && mode() !== 'self' && !own.signIn) await stopLocal(); throw e; }
    if (!first) return done;
    const told = result(done);
    await signedIn();
    return told;
  });

  /** What the form does with the APP itself. */
  const central = {
    status, config: () => config.get(), save: setConfig,
    needs: (rule, run) => named(rule, run),
    async problem() {
      const {account: a} = settings(), {main, state} = typeof a === 'object' ? await readLease1(a.lease) : {}, lacks = state ? null : await accountRule({account: a}, main);
      return lacks && permission(lacks);
    },
    accountOf: async lease => { const {transfer: _, ...state} = await accountState({account: {lease}}); return state; },
    use: inTurn(async lease => {
      await keepProvider({});
      const {version} = await config.set({config: ({limits: _, provider: __, ...c}) => ({...c, account: {lease}})});
      await apply();
      void statusChanged();
      return {version};
    }),
    pending: async () => { const now = backend && await backend.catch(() => null); return now?.account?.signIn ?? now?.accounts?.pending ?? null; },
    logins: async () => mode() === 'self' ? await (await local()).accounts?.list() ?? null : null,
    addLogin,
    keys: !!provider.keys,
    /** Nothing is stored: the form asks before it changes the configuration. */
    async keyModels({key, provider: next}) {
      const own = next ? config.validate({provider: next}).provider : settings().provider;
      if (next) await inTurn(keepProvider)({provider: own});
      return own ? keyModels({provider: own, key}) : [];
    },
    setLogin: async input => (await several()).settings(input),
    selectLogin: async input => (await several()).select(input),
    dropLogin: async input => (await several()).logout(input),
    async signIn() {
      const {account: own} = await local();
      if (!own) throw new MethodError('not_supported', `${provider.title} cannot sign in here`);
      // A profile may have signed in before it became one.
      if ((await own.status()).state === 'ok') { await signedIn(); return {signedIn: true}; }
      if (settings().provider) throw new MethodError('key_required', 'This provider needs a key');
      return own.start ? own.start() : {window: true};
    },
    async cancelSignIn() {
      if (!backend) return;
      const now = await backend;
      await now.account?.cancel();
      await now.accounts?.cancel();
      // It was started for the sign-in only.
      if (mode() !== 'self') await stopLocal();
    },
    async signOut() {
      if (mode() !== 'self') throw new MethodError('not_logged_in', 'This APP is not signed in itself');
      await (await local()).account.logout();
    },
    models: async () => (mode() === 'lease' ? link ? await link.call('account.models', {}) : {models: []} : mode() ? await models() : {models: []}).models,
  };

  /** Of a sign-in that takes the place of the account of another APP once it has succeeded. */
  const result = begun => mode() === 'lease' ? {...begun, warnings: [...begun.warnings ?? [], 'After the sign-in this APP uses its own account. The sessions made so far stay with the main APP and are no longer seen here.']} : begun;

  const names = ['session.create', 'session.list', 'session.get', 'session.history', 'session.send', 'session.run', 'session.interrupt', 'session.turn.get', 'session.rename', 'session.settings.set', 'session.fork', 'session.compact', 'session.handoff', 'session.export', 'session.import', 'session.delete', 'execute'];
  const methods = {
    'agent.status': status,
    'agent.config.get': async () => { const {config: c, version} = config.get(); return {config: c, version}; },
    'agent.config.set': setConfig,
    'agent.models': async () => { if (!mode()) throw unconfigured(); return {models: await central.models()}; },
    'account.status': async (_, ctx) => { asProfile(ctx); return {provider: provider.name, ...await (await local()).status(), ...service(), ...await formats()}; },
    [`${provider.name}.sessions.list`]: everySession.list,
    [`${provider.name}.sessions.export`]: everySession.export,
    'account.models': async (_, ctx) => { asProfile(ctx); return models(); },
    ...(provider.accounts ? {
      [`${provider.name}.accounts.list`]: async () => (await several()).list(),
      [`${provider.name}.accounts.login`]: addLogin,
      [`${provider.name}.accounts.settings`]: async input => (await several()).settings(input),
      [`${provider.name}.accounts.select`]: async input => (await several()).select(input),
      [`${provider.name}.accounts.logout`]: async input => (await several()).logout(input),
    } : {}),
    ...Object.fromEntries(names.flatMap(n => [[`agent.${n}`, user(n)], [`account.${n}`, account(n)]])),
  };

  return {
    methods, status, statusChanged,
    // For the methods of one provider only.
    /** "self", "lease" for a profile, null without an account. */
    get mode() { return mode(); },
    /** The lease of a profile and the APP that gave it. Throws account_unavailable. */
    async account() {
      if (!link) throw accountError('lease_missing');
      const {main, state} = await readLease1(link.lease);
      if (state) throw accountError(state);
      return {lease: link.lease, main};
    },
    /** For serveTerminals. */
    openTerminal: terminal,
    /** Lets only profiles through, as in every account.*. */
    checkAccount: checkProfile,
    /** The backend, for the sign-in of the provider. */
    local,
    signedIn,
    onEvent({name, data}) {
      const lease = data?.lease;
      if (!lease || !name.startsWith('pappai.lease.')) return;
      if (link?.lease === lease) { void statusChanged(); if (name !== 'pappai.lease.suspended') void link.keep(); return; }
      if (!backend) return;
      void backend.then(({sessions}) => name === 'pappai.lease.revoked' ? sessions.leaseClosed(lease) : name === 'pappai.lease.suspended' ? sessions.leaseSuspended(lease) : null).catch(e => log(`a lease was not followed: ${e.code ?? e.message}`));
    },
    start: apply,
    async stop() { stopped = true; link?.close(); await stopLocal(); },
  };
}
