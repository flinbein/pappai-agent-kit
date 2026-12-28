import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { createAgent } from '../src/agent.mjs';
import { ConfigStore, validateConfig } from '../src/config.mjs';
import { MethodError, OperationError } from '../src/runtime.mjs';
import { SessionIndex } from '../src/sessions.mjs';

const tick = () => new Promise(r => setTimeout(r, 15));
const fail = (code, message) => { throw new OperationError({code, message}); };

/** A small pappai: leases, permissions, and the APPs created here, which call each other through their leases. */
function workspace() {
  // open: the folders that a lease opens; every one without an entry.
  const w = {open: {}, homes: {}, leases: {}, denied: new Set(), apps: {}, connections: [], calls: [], stopped: new Set()};
  let n = 0;
  w.lease = (id, lessor, to, extra = {}) => { w.leases[id] = {lessor, to, delegate: 1, suspended: false, ...extra}; return id; };
  const call = async (as, node, method, input) => {
    w.calls.push([as, node, method, input]);
    if (method === '$.new.lease') { const id = `new${++n}`; if (w.denied.has(`lease ${input.to[0]}`)) fail('pappai.permission_denied'); w.leases[id] = {lessor: as, to: input.to, delegate: input.delegate, suspended: false, rpc: input.rpc}; return {id}; }
    const lease = w.leases[node];
    if (!lease) fail('pappai.not_found');
    if (method === '$.node.get') return {id: node, type: 'lease', name: node, parentId: lease.lessor};
    if (method === '$.lease.get') return {to: lease.to, delegate: lease.delegate, suspended: lease.suspended, exec: lease.exec ?? false};
    if (method === '$.lease.holders.add') { if (w.denied.has(`lease ${input.node}`)) fail('pappai.permission_denied'); lease.to = [...lease.to, input.node]; return {}; }
    if (method === '$.permissions.set') { lease.rpc = input.permissions; return {}; }
    if (method === '$.node.delete') { delete w.leases[node]; return {}; }
    fail('pappai.not_found', method);
  };
  w.runtime = self => ({
    call: (node, method, input = {}) => call(self, node, method, input),
    discover: async () => {
      const mine = Object.entries(w.leases).filter(([, l]) => l.to.includes(self));
      return {nodes: [...new Set(mine.map(([, l]) => l.lessor))].map(id => ({id, parentId: '~', type: 'user', name: id})).concat(mine.map(([id, l]) => ({id, parentId: l.lessor, type: 'lease', name: id})))};
    },
    check: async action => !w.denied.has(`${action.type} ${action.node ?? ''}`.trim()),
    published: [], async publish(event, data, options = {}) { this.published.push({event, data, ...options}); for (const c of w.connections) if (c.open && options.to === c.lease && w.leases[c.lease]?.lessor === self) c.onMessage({method: '$.event', params: {name: event, from: self, data}}); },
  });
  /** Connections through a lease reach the APP that lent it. */
  w.connectLease = holder => async (lease, onMessage) => {
    const l = w.leases[lease];
    if (!l) fail('pappai.not_found');
    if (l.suspended || w.stopped.has(l.lessor)) fail('pappai.lease_suspended');
    const abort = new AbortController(), closed = Promise.withResolvers();
    const c = {lease, onMessage, open: true, abort, close() { c.open = false; abort.abort(); closed.resolve(); }, closed: closed.promise,
      request: async (method, params) => {
        if (method !== 'call') return {};
        if (l.suspended || w.stopped.has(l.lessor)) fail('pappai.lease_suspended');
        try { return await w.apps[params.node].methods[params.method](params.input, {call: {from: l.lessor, lease, holder, streams: {}}, signal: abort.signal}); } catch (e) { return fail(e.code, e.message); }
      }};
    w.connections.push(c);
    return c;
  };
  return w;
}

function backend(name) {
  const index = new SessionIndex(':memory:'), log = [];
  let n = 0;
  return {log, index, windows: [], async openTerminal(x) { if (this.broken) fail('agent.environment_failed', 'no'); this.windows.push(x); return {command: 'codex', args: [x.row.session], close: async () => {}}; }, stopped: 0, accountStatus: {state: 'ok', label: 'me', plan: 'plus'},
    async status() { return {...this.accountStatus, version: '1'}; },
    reads: {list: ({leases, ...x}) => { log.push(['list', x]); return {sessions: index.list(x).rows.map(r => leases ? {session: r.session, lease: r.lease, cwd: null} : r.session)}; }, get: row => ({session: row.session}), history: async (row, p) => ({row: row.session, p}), turn: async (row, turn) => ({row: row.session, turn})},
    sessions: {
      create: async x => { log.push(['create', x]); const session = `${name}${++n}`; index.add({session, owner: x.owner, lessor: x.lease ? x.lessor : null, lease: x.lease ?? null, settings: x.settings, state: {access: x.access}}); return {session, mcp: []}; },
      send: async (row, x) => { log.push(['send', row.session, x]); return {turn: 'T', started: true}; },
      run: async (row, x) => { log.push(['run', row.session, x]); return new Promise(r => x.signal.addEventListener('abort', () => { log.push(['left']); r({turn: 'T', status: 'working'}); })); },
      interrupt: async row => { log.push(['interrupt', row.session]); }, delete: async row => { index.remove(row.session); }, rename: async (row, t) => { log.push(['rename', t]); }, set: async () => {}, fork: async (row, x) => { log.push(['fork', x]); return {session: 'F'}; },
      handoff: async () => 'SUMMARY', execute: async x => { log.push(['execute', x]); return {output: `did ${x.input}`}; }, leaseClosed: async l => { log.push(['closed', l]); }, leaseSuspended: async l => { log.push(['suspended', l]); },
    },
    async stop({finish = false} = {}) { this.stopped++; this.finished = finish; index.close(); }};
}

async function app(t, w, id, config, {imagegen = false} = {}) {
  const store = new ConfigStore(join(mkdtempSync(join(tmpdir(), 'agent-')), 'config.json'), {validate: c => validateConfig(c, {imagegen})});
  if (config) await store.set({config});
  const runtime = w.runtime(id), local = [];
  const agent = createAgent({runtime, self: id, config: store, provider: {name: 'codex', title: 'Codex', version: '1', imagegen}, connectLease: w.connectLease(id), delays: [5],
    // The script of the real one takes the first folder that it can enter.
    findFolder: async (lease, folders) => [...folders, w.homes[lease]].find(f => f && (w.open[lease]?.includes(f) ?? true)) ?? null,
    startBackend: async publish => { const b = backend(id); b.publish = publish; local.push(b); return b; }, log: () => {}});
  t.after(() => agent.stop());
  w.apps[id] = agent;
  await agent.start();
  return {agent, runtime, store, local, events: name => runtime.published.filter(p => p.event === name),
    call: (method, input = {}, call = {}, more = {}) => agent.methods[method](input, {call: {from: 'CALLER', lease: null, holder: null, streams: {}, ...call}, signal: new AbortController().signal, ...more})};
}
/** MAIN, a profile with the lease P1, and the lease S of a caller for the profile. */
async function pair(t, config = {}, options) {
  const w = workspace();
  const main = await app(t, w, 'MAIN', {account: 'self', defaults: {model: 'main-model'}, ...(options?.imagegen ? {imagegen: false} : {})}, options);
  w.lease('P1', 'MAIN', ['PROFILE']); w.lease('S', 'CALLER', ['PROFILE']);
  const profile = await app(t, w, 'PROFILE', {account: {lease: 'P1'}, ...config}, options);
  return {w, main, profile, backend: main.local[0]};
}

test('an APP without an account says so and starts nothing', async t => {
  const a = await app(t, workspace(), 'A');
  assert.deepEqual(await a.call('agent.status'), {provider: {name: 'codex', version: '1'}, account: {mode: null, state: 'unconfigured'}, mcp: [], pappai: true, configVersion: 0});
  await assert.rejects(a.call('agent.session.list'), {code: 'unconfigured'});
  await assert.rejects(a.call('account.status', {}, {lease: 'X', holder: 'P'}), {code: 'account_not_local'});
  assert.equal(a.local.length, 0);
});

test('the APP that holds the account serves its callers itself', async t => {
  const w = workspace();
  const a = await app(t, w, 'MAIN', {account: 'self', mcp: [{node: 'GH'}], defaults: {model: 'm', instructions: 'A', strict: true}});
  w.lease('L', 'CALLER', ['MAIN']); w.lease('OTHERS', 'SOMEBODY', ['MAIN']);
  await assert.rejects(a.call('agent.session.create', {lease: 'OTHERS'}), {code: 'permission_denied'});
  const {session} = await a.call('agent.session.create', {lease: 'L', title: 'T', settings: {instructions: 'B'}});
  const [, made] = a.local[0].log[0];
  assert.deepEqual([made.owner, made.lease, made.title, made.strict, made.settings.model, made.settings.instructions, made.settings.strict], [null, 'L', 'T', true, 'm', 'A\n\nB', undefined]);
  assert.deepEqual(made.access, {mcpLease: null, mcp: [{node: 'GH'}], pappai: true});
  assert.deepEqual(await a.call('agent.session.send', {session, input: 'hi', turn: 'new'}), {turn: 'T', started: true});
  assert.deepEqual(a.local[0].log.at(-1), ['send', session, {input: 'hi', turn: 'new', access: made.access}]);
  await assert.rejects(a.call('agent.session.send', {session: 'none', input: 'x'}), {code: 'agent.session_not_found'});
  await assert.rejects(a.call('agent.session.send', {session}), {code: 'invalid_input'});
  assert.deepEqual(await a.call('agent.session.history', {session, limit: 3}), {row: session, p: {limit: 3}});
  assert.equal(made.lessor, 'CALLER');
  a.local[0].publish({owner: null, lessor: 'CALLER'}, 'session.turn', {n: 1}); a.local[0].publish({owner: 'P1', lessor: 'CALLER'}, 'session.turn', {n: 2});
  for (const owner of [null, 'P1']) a.local[0].publish({owner, lessor: null}, 'session.turn', {n: 'unbound'});
  assert.deepEqual(a.runtime.published, [{event: 'agent.session.turn', data: {n: 1}, to: ['CALLER', 'CALLER/*']}, {event: 'account.session.turn', data: {n: 2, lessor: 'CALLER'}, to: 'P1'}]);
});

test('text may come on stdin and go to stdout', async t => {
  const a = await app(t, workspace(), 'MAIN', {account: 'self'});
  let written = '';
  const stdout = async () => new Writable({write(d, _, next) { written += d; next(); }});
  assert.deepEqual(await a.call('agent.execute', {}, {streams: {stdin: true, stdout: true}}, {stdin: async () => Readable.from([Buffer.from('при'), Buffer.from('вет')]), stdout}), {});
  assert.equal(written, 'did привет');
  assert.deepEqual(await a.call('agent.execute', {input: 'x'}), {output: 'did x'});
  await assert.rejects(a.call('agent.execute', {}, {streams: {stdin: true}}, {stdin: async () => Readable.from([Buffer.alloc(5 * 2 ** 20)])}), {code: 'agent.input_too_large'});
});

test('a profile works through its lease with its own settings and connections', async t => {
  const {w, main, profile, backend: b} = await pair(t, {mcp: [{node: 'GH', tools: {allow: ['x']}}], pappai: false, defaults: {effort: 'low'}});
  const {session} = await profile.call('agent.session.create', {lease: 'S', settings: {instructions: 'I'}});
  const [, made] = b.log.at(-1);
  assert.deepEqual([made.owner, made.lease, made.settings.model, made.settings.effort, made.settings.instructions], ['P1', 'S', undefined, 'low', 'I']);
  assert.deepEqual([made.access.mcp, made.access.pappai, w.leases[made.access.mcpLease].lessor, w.leases[made.access.mcpLease].to], [[{node: 'GH', tools: {allow: ['x']}}], false, 'PROFILE', ['MAIN']]);
  assert.deepEqual(w.leases.S.to, ['PROFILE', 'MAIN']);
  assert.deepEqual(await profile.call('agent.session.send', {session, input: 'hi'}), {turn: 'T', started: true});
  assert.deepEqual(b.log.at(-1)[2].access, made.access);
  assert.deepEqual(await profile.call('agent.session.handoff', {session}), {output: 'SUMMARY'});
  assert.deepEqual((await profile.call('agent.execute', {input: 'q'})), {output: 'did q'});
  // The sessions of the main APP and of another profile are not there for it.
  w.lease('M', 'CALLER', ['MAIN']);
  const direct = (await main.call('agent.session.create', {lease: 'M'})).session;
  await assert.rejects(profile.call('agent.session.get', {session: direct}), {code: 'agent.session_not_found', message: 'No such session'});
  assert.deepEqual((await profile.call('agent.session.list')).sessions, [session]);
  assert.deepEqual((await main.call('agent.session.list')).sessions.sort(), [direct, session].sort());
  // A direct caller of the main APP continues the session with the connections of its profile.
  await main.call('agent.session.send', {session, input: 'x'});
  assert.deepEqual(b.log.at(-1)[2].access, made.access);
});

test('a caller works only with the sessions of its own leases, here and through a profile', async t => {
  const {w, main, profile} = await pair(t);
  w.lease('SM', 'CALLER', ['MAIN']); w.lease('OM', 'OTHER', ['MAIN']); w.lease('OP', 'OTHER', ['PROFILE']);
  for (const [a, mine, theirs] of [[main, 'SM', 'OM'], [profile, 'S', 'OP']]) {
    const own = (await a.call('agent.session.create', {lease: mine})).session, foreign = (await a.call('agent.session.create', {lease: theirs}, {from: 'OTHER'})).session;
    main.local[0].index.add({session: `${own}-unbound`, owner: a === main ? null : 'P1', lease: null});
    const {sessions} = await a.call('agent.session.list');
    assert.ok(sessions.includes(own) && !sessions.includes(foreign) && !sessions.includes(`${own}-unbound`), `${sessions}`);
    const refused = {code: 'agent.session_not_found', message: 'No such session'};
    for (const [method, input] of [['get'], ['history'], ['send', {input: 'x'}], ['run', {input: 'x'}], ['interrupt'], ['turn.get', {turn: 'T'}], ['rename', {title: 'x'}], ['settings.set', {settings: {}}], ['fork'], ['handoff'], ['delete']])
      for (const session of [foreign, `${own}-unbound`, 'none']) await assert.rejects(a.call(`agent.session.${method}`, {session, ...input}), refused, method);
    // A scheduler that calls for the owner of a session is not the owner.
    await assert.rejects(a.call('agent.session.get', {session: own}, {from: 'CRON', restrictedBy: [{id: 'CALLER', type: 'user'}]}), refused);
    await assert.rejects(a.call('agent.session.get', {session: own}, {restrictedBy: [{id: 'OTHER', type: 'user'}]}), refused);
    assert.deepEqual((await a.call('agent.session.list', {}, {restrictedBy: [{id: 'OTHER', type: 'user'}]})).sessions, []);
    assert.equal((await a.call('agent.session.get', {session: foreign}, {from: 'OTHER'})).session, foreign);
  }
});

test('each APP decides about images for the sessions that come through it', async t => {
  const {w, main, profile, backend: b} = await pair(t, {}, {imagegen: true});
  await profile.call('agent.session.create', {lease: 'S'});
  assert.equal(b.log.at(-1)[1].access.imagegen, true);
  w.lease('M', 'CALLER', ['MAIN']);
  await main.call('agent.session.create', {lease: 'M'});
  assert.equal(b.log.at(-1)[1].access.imagegen, false);
  assert.deepEqual([(await main.call('agent.status')).imagegen, (await profile.call('agent.status')).imagegen], [false, true]);
  await profile.call('agent.config.set', {config: {account: {lease: 'P1'}, imagegen: false}});
  await profile.call('agent.execute', {input: 'x'});
  assert.equal(b.log.at(-1)[1].access.imagegen, false);
});

test('methods of one provider learn how this APP reaches its account', async t => {
  const {w, main, profile} = await pair(t);
  assert.deepEqual([main.agent.mode, await profile.agent.account()], ['self', {lease: 'P1', main: 'MAIN'}]);
  w.stopped.add('MAIN'); w.leases.P1.suspended = true;
  await assert.rejects(profile.agent.account(), {code: 'account_unavailable'});
  const through = {call: {from: 'MAIN', lease: 'P1', holder: 'PROFILE'}};
  await main.agent.checkAccount(through);
  await assert.rejects(main.agent.checkAccount({call: {from: 'X', lease: null}}), {code: 'permission_denied'});
  await assert.rejects(profile.agent.checkAccount(through), {code: 'account_not_local'});
});

test('a profile cannot use the rights of the main APP', async t => {
  const {w, main} = await pair(t);
  w.lease('FOREIGN', 'CALLER', ['OTHER', 'MAIN']); w.lease('S2', 'CALLER', ['PROFILE', 'MAIN']);
  const through = {from: 'MAIN', lease: 'P1', holder: 'PROFILE'};
  await assert.rejects(main.call('account.session.create', {userLease: 'FOREIGN'}, through), {code: 'permission_denied'});
  await assert.rejects(main.call('account.session.create', {userLease: 'S2', mcp: [{node: 'GH'}]}, through), {code: 'permission_denied', message: /mcpLease/});
  await assert.rejects(main.call('account.session.create', {userLease: 'S2'}), {code: 'permission_denied'});
  await assert.rejects(main.call('account.session.list'), {code: 'permission_denied'});
});

test('a caller that leaves a profile leaves the main APP too', async t => {
  const {profile, backend: b} = await pair(t);
  const {session} = await profile.call('agent.session.create', {lease: 'S'});
  const abort = new AbortController();
  const run = profile.call('agent.session.run', {session, input: 'x'}, {}, {signal: abort.signal}).catch(() => {});
  await tick(); abort.abort(); await tick();
  assert.deepEqual(b.log.at(-1), ['left']);
  await run;
});

test('events of its sessions reach a profile, also after the connection was lost', async t => {
  const {w, profile, backend: b} = await pair(t);
  const mine = {owner: 'P1', lessor: 'CALLER'};
  b.publish(mine, 'session.turn', {session: 's'}); b.publish({...mine, owner: 'P2'}, 'session.turn', {session: 'foreign'}); await tick();
  assert.deepEqual(profile.events('agent.session.turn'), [{event: 'agent.session.turn', data: {session: 's'}, to: ['CALLER', 'CALLER/*']}]);
  w.connections.find(c => c.open).close(); await tick(); await tick();
  b.publish(mine, 'sessions.changed', {session: 's2'}); await tick();
  assert.deepEqual(profile.events('agent.sessions.changed').map(e => e.data.session), ['s2']);
});

test('the state of a profile names what is wrong with its account', async t => {
  const {w, main, profile, backend: b} = await pair(t);
  const state = async () => { const {account} = await profile.call('agent.status'); return account; };
  assert.deepEqual(await state(), {mode: 'lease', lease: 'P1', state: 'ok', label: 'me', plan: 'plus'});
  b.accountStatus = {state: 'login_required'};
  assert.equal((await state()).state, 'login_required');
  w.stopped.add('MAIN');
  assert.equal((await state()).state, 'main_unreachable');
  w.stopped.delete('MAIN'); w.leases.P1.suspended = true;
  assert.equal((await state()).state, 'lease_suspended');
  await assert.rejects(profile.call('agent.session.list'), {code: 'account_unavailable', message: /lease_suspended/});
  delete w.leases.P1;
  assert.equal((await state()).state, 'lease_missing');
  void main;
});

test('a missing permission is named where it is needed', async t => {
  const {w, profile} = await pair(t, {mcp: [{node: 'GH'}]});
  w.lease('CLOSED', 'CALLER', ['PROFILE'], {delegate: false});
  await assert.rejects(profile.call('agent.session.create', {lease: 'CLOSED'}), {code: 'lease_delegate'});
  w.denied.add('lease MAIN'); w.denied.add('call GH');
  await assert.rejects(profile.call('agent.session.create', {lease: 'S'}), {code: 'permission_denied', message: /\{"node":"MAIN","lease":true\}/});
  const {mcp} = await profile.call('agent.status');
  assert.deepEqual(mcp, [{node: 'GH', state: 'permission_denied', hint: 'This APP, and every team above it that limits permissions, needs {"node":"GH","methods":"mcp.use"}'}]);
  const {warnings, version} = await profile.call('agent.config.set', {config: {account: {lease: 'P1'}, mcp: [{node: 'GH'}]}});
  assert.deepEqual([version, warnings.map(x => [x.field, x.code])], [2, [['/account', 'permission_denied'], ['/mcp/0', 'permission_denied']]]);
  await assert.rejects(profile.call('agent.config.set', {config: {account: {lease: 'NONE'}}, strict: true}), {code: 'invalid_config', data: {warnings: [{field: '/account', code: 'lease_missing', hint: 'The lease does not exist or was not given to this APP'}]}});
  assert.equal((await profile.call('agent.config.get')).version, 2);
});

test('the account changes with the configuration', async t => {
  const {w, main, profile} = await pair(t);
  assert.equal(profile.local.length, 0);
  const status = await profile.agent.signIn(async () => { await tick(); return {url: 'U'}; });
  assert.deepEqual([status.url, status.warnings.length, profile.local.length], ['U', 1, 1]);
  assert.deepEqual(profile.store.get().config.account, {lease: 'P1'});
  await profile.agent.signedIn();
  assert.equal(profile.store.get().config.account, 'self');
  w.lease('OWN', 'CALLER', ['PROFILE']);
  await profile.call('agent.session.create', {lease: 'OWN'});
  assert.equal(profile.local[0].log.length, 1);
  assert.ok(profile.events('agent.status.changed').length > 0);
  await profile.call('agent.config.set', {config: {account: {lease: 'P1'}}});
  assert.deepEqual([profile.local[0].stopped, profile.local[0].finished], [1, true]);
  assert.equal((await profile.call('agent.status')).account.mode, 'lease');
  void main;
});

test('a sign-in keeps the limits', async t => {
  const a = await app(t, workspace(), 'A', {limits: {maxActiveTurns: 1}});
  await a.agent.signIn(async () => ({}));
  await a.agent.signedIn();
  assert.deepEqual([a.store.get().config.account, a.store.get().config.limits.maxActiveTurns], ['self', 1]);
});

test('news of leases reach the sessions and the status', async t => {
  const {w, main, profile, backend: b} = await pair(t);
  main.agent.onEvent({name: 'pappai.lease.revoked', data: {lease: 'S', reason: 'revoked'}}); main.agent.onEvent({name: 'pappai.lease.suspended', data: {lease: 'S2'}}); await tick();
  assert.deepEqual(b.log, [['closed', 'S'], ['suspended', 'S2']]);
  const before = profile.events('agent.status.changed').length;
  w.leases.P1.suspended = true;
  profile.agent.onEvent({name: 'pappai.lease.suspended', data: {lease: 'P1'}}); await tick();
  const news = profile.events('agent.status.changed').slice(before);
  assert.equal(news.at(-1).data.status.account.state, 'lease_suspended');
  b.accountStatus = {state: 'expired'};
  await main.agent.statusChanged();
  assert.deepEqual(main.events('agent.status.changed').map(e => e.to), [undefined]);
  void MethodError;
});

const ALL = {exec: true, delegate: 1};
/** The form of APP a, as CALLER; `lent` is the lease that came with the call. */
const visit = (a, call = {}) => a.agent.openTerminal('codex.terminal', {}, {call: {from: 'CALLER', lease: null, holder: null, lent: null, ...call}});

test('the form of a terminal lists every session of the APP and opens it with its own lease', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self', mcp: [{node: 'GH'}], defaults: {model: 'm'}}), b = a.local[0];
  w.lease('L', 'CALLER', ['MAIN'], ALL); w.lease('O', 'SOMEBODY', ['MAIN'], ALL);
  const {session} = await a.call('agent.session.create', {lease: 'O'}, {from: 'SOMEBODY'});
  const v = await visit(a);
  assert.deepEqual(v.form, {title: 'Codex', lent: null});
  const {sessions: [row]} = await v.list({});
  assert.deepEqual([row.session, row.lease], [session, {id: 'O', name: 'O', lessorName: 'SOMEBODY'}]);
  await v.open({session});
  assert.deepEqual([b.windows[0].row.session, b.windows[0].lent], [session, undefined]);
  await assert.rejects(v.open({session: 'none'}), {code: 'agent.session_not_found'});
  await v.remove({session});
  assert.deepEqual((await v.list({})).sessions, []);
});

test('a new session gets a lease of the caller, or works with what the call lends', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self', mcp: [{node: 'GH'}], defaults: {model: 'm', instructions: 'A'}}), b = a.local[0];
  w.lease('L', 'CALLER', ['MAIN'], ALL); w.lease('O', 'SOMEBODY', ['MAIN'], ALL); w.lease('E', 'CALLER', ['MAIN'], ALL);
  const made = () => b.log.filter(([n]) => n === 'create').at(-1)[1], v = await visit(a);
  await v.open({lease: 'L', cwd: '/w', instructions: 'B'});
  assert.deepEqual([made().lease, made().lent, made().lessor, made().settings, made().access.mcp], ['L', undefined, 'CALLER', {project: {instructions: true, skills: true}, skills: [], model: 'm', instructions: 'A\n\nB', cwd: '/w'}, [{node: 'GH'}]]);
  await assert.rejects(v.open({cwd: '/w'}), {code: 'lease_required', data: {path: '/lease'}});
  await assert.rejects(v.open({lease: 'O', cwd: '/w'}), {code: 'permission_denied'});
  const lent = await visit(a, {lent: 'E'});
  assert.deepEqual(lent.form.lent, {});
  await lent.open({cwd: '/w'});
  assert.deepEqual([made().lease, made().lent, b.windows.at(-1).lent], [undefined, 'E', 'E']);
  await assert.rejects(lent.open({lease: 'L', cwd: '/w'}), {code: 'invalid_input'});
  const {session} = b.windows.at(-1).row;
  await lent.open({session, cwd: '/v'});
  assert.deepEqual([b.windows.at(-1).lent, b.windows.at(-1).cwd], ['E', '/v']);
  await assert.rejects(v.open({session, cwd: '/v'}), {code: 'lease_required'});
  b.broken = true;
  const before = b.index.owned().length;
  await assert.rejects(lent.open({cwd: '/w'}), {code: 'agent.environment_failed'});
  assert.equal(b.index.owned().length, before, 'no empty session is left');
});

test('a folder is the first that the lease opens, and one that it does not open is refused at its field', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self', defaults: {cwd: '/default'}});
  w.lease('L', 'CALLER', ['MAIN'], ALL); w.lease('N', 'CALLER', ['MAIN'], {delegate: 1}); w.lease('O', 'SOMEBODY', ['MAIN'], ALL); w.lease('E', 'CALLER', ['MAIN'], ALL);
  const v = await visit(a), folder = async x => (await v.folder(x)).cwd;
  w.open = {L: ['/default', '/old', '/home/c'], E: ['/home/c']}; w.homes = {L: '/home/c', E: '/home/c'};
  assert.deepEqual([await folder({lease: 'L', cwd: '/old'}), await folder({lease: 'L', cwd: '/gone'}), await folder({lease: 'L'})], ['/old', '/default', '/default']);
  assert.equal((await (await visit(a, {lent: 'E'})).folder({})).cwd, '/home/c');
  w.open.L = []; w.open.N = [];
  assert.deepEqual([await folder({lease: 'L'}), await folder({lease: 'N'}), await folder({})], ['/tmp', '/tmp', '/tmp']);
  await assert.rejects(v.folder({lease: 'O'}), {code: 'permission_denied'});
  await assert.rejects(v.open({lease: 'L', cwd: '/no'}), {code: 'invalid_input', data: {path: '/cwd'}});
  await assert.rejects(v.open({lease: 'L', cwd: 'relative'}), {code: 'invalid_input', data: {path: '/cwd'}});
});

test('only the leases of the caller are offered, with what they lack', async t => {
  const {w, main, profile} = await pair(t);
  delete w.leases.S;
  for (const [id, more] of [['good', ALL], ['still', {...ALL, suspended: true}], ['reads', {delegate: 1}], ['kept', {...ALL, delegate: false}]]) for (const to of ['MAIN', 'PROFILE']) w.lease(`${id}-${to}`, 'CALLER', [to], more);
  w.lease('X', 'SOMEBODY', ['MAIN', 'PROFILE'], ALL);
  const problems = async a => Object.fromEntries((await (await visit(a)).leases()).map(l => [l.id.split('-')[0], l.problem]));
  const direct = await problems(main), through = await problems(profile);
  assert.deepEqual([Object.keys(direct).sort(), direct.good, direct.kept, through.good], [['good', 'kept', 'reads', 'still'], undefined, undefined, undefined]);
  assert.match(direct.still, /suspended/); assert.match(direct.reads, /run programs/); assert.match(through.kept, /delegat/);
  w.lease('E', 'CALLER', ['MAIN'], {delegate: 1});
  const v = await visit(main, {lent: 'E'});
  assert.match(v.form.lent.problem, /run programs/);
  await assert.rejects(v.open({cwd: '/tmp'}), {code: 'lease_required'});
});

test('a terminal of a profile is a terminal of the main APP', async t => {
  const {w, main, profile, backend: b} = await pair(t, {mcp: [{node: 'GH'}], defaults: {effort: 'low'}});
  Object.assign(w.leases.S, ALL); w.lease('E', 'CALLER', ['PROFILE'], ALL); w.lease('M', 'CALLER', ['MAIN'], ALL);
  await main.call('agent.session.create', {lease: 'M'});
  const through = {call: {from: 'MAIN', lease: 'P1', holder: 'PROFILE'}};
  const follow = async ({command, args}) => {
    assert.deepEqual([command, args.slice(0, 5), args.at(-1)], ['pappai', ['--as', 'P1', 'call', 'MAIN', 'account.terminal'], '--tty']);
    const body = JSON.parse(args[5]);
    await (await main.agent.openTerminal('account.terminal', body, through)).open({});
    return body;
  };
  const v = await visit(profile);
  assert.deepEqual((await v.list({})).sessions, []);
  const body = await follow(await v.open({lease: 'S', cwd: '/w', instructions: 'I'}));
  assert.deepEqual(w.leases.S.to, ['PROFILE', 'MAIN']);
  assert.deepEqual([body.userLease, body.settings.effort, body.settings.instructions, body.settings.cwd, body.mcp], ['S', 'low', 'I', '/w', [{node: 'GH'}]]);
  assert.deepEqual([b.windows[0].row.owner, b.windows[0].row.lessor, b.windows[0].access.mcp], ['P1', 'CALLER', [{node: 'GH'}]]);
  const {sessions: [row]} = await v.list({});
  assert.deepEqual(row.lease, {id: 'S', name: 'S', lessorName: 'CALLER'});
  await follow(await v.open({session: row.session}));

  const lent = await visit(profile, {lent: 'E'});
  const opened = await follow(await lent.open({cwd: '/w'}));
  assert.deepEqual([opened.windowLease, opened.userLease, w.leases.E.to], ['E', undefined, ['PROFILE', 'MAIN']]);
  const {session, lease, lessor, owner} = b.windows.at(-1).row;
  assert.deepEqual([b.windows.at(-1).lent, lease, owner], ['E', null, 'P1']);
  await follow(await lent.open({session, cwd: '/v'}));
  assert.deepEqual([b.windows.at(-1).lent, b.windows.at(-1).cwd], ['E', '/v']);
  await lent.remove({session});
  assert.equal((await lent.list({})).sessions.length, 1);

  const refused = async (input, code, call = through) => assert.rejects(async () => (await main.agent.openTerminal('account.terminal', input, call)).open({}), {code});
  await refused(body, 'permission_denied', {call: {from: 'X', lease: null}});
  w.lease('F', 'SOMEBODY', ['MAIN'], ALL);
  await refused({windowLease: 'F'}, 'permission_denied');
  await refused({windowLease: 'E', userLease: 'S'}, 'invalid_input');
  await refused({}, 'lease_required');
  await refused({session: b.index.owned().find(r => r.owner === null)?.session ?? 'none'}, 'agent.session_not_found');
});

test('an open form does not outlive the account of its APP', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self'}), v = await visit(a);
  w.lease('P1', 'OTHER', ['MAIN']);
  await a.call('agent.config.set', {config: {account: {lease: 'P1'}}});
  for (const work of [() => v.list({}), () => v.remove({session: 'S'}), () => v.open({session: 'S'})]) await assert.rejects(work, {code: 'account_unavailable'});
  assert.equal(a.local.length, 1, 'nothing starts again');
});

test('a form that cannot work says so before it opens', async t => {
  await assert.rejects(visit(await app(t, workspace(), 'A')), {code: 'unconfigured'});
  const {w, profile} = await pair(t);
  w.leases.P1.suspended = true;
  for (const c of w.connections) c.close();
  await tick();
  await assert.rejects(visit(profile), {code: 'account_unavailable'});
});
