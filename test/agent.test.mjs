import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { createAgent } from '../src/agent.mjs';
import { ConfigStore, validateConfig } from '../src/config.mjs';
import { MethodError, OperationError } from '../src/runtime.mjs';
import { SessionIndex } from '../src/sessions.mjs';
import { closing } from '../src/transfer.mjs';

const tick = () => new Promise(r => setTimeout(r, 15));
const fail = (code, message) => { throw new OperationError({code, message}); };

/** A small pappai: leases, permissions, and the APPs created here, which call each other through their leases. */
function workspace() {
  // open: the folders that a lease opens; every one without an entry.
  // reads: the MCP APPs whose tools somebody may read; folders: what files.list answers.
  const w = {reads: {}, folders: {}, open: {}, homes: {}, leases: {}, denied: new Set(), apps: {}, connections: [], calls: [], stopped: new Set(), visible: []};
  let n = 0;
  w.lease = (id, lessor, to, extra = {}) => { w.leases[id] = {lessor, to, delegate: 1, suspended: false, ...extra}; return id; };
  const call = async (as, node, method, input) => {
    w.calls.push([as, node, method, input]);
    if (method === '$.new.lease') { const id = `new${++n}`; if (w.denied.has(`lease ${input.to[0]}`)) fail('pappai.permission_denied'); w.leases[id] = {lessor: as, to: input.to, delegate: input.delegate, suspended: false, rpc: input.rpc}; return {id}; }
    if (method === 'mcp.tools') { if (!(w.reads[as] ?? []).includes(node)) fail('pappai.permission_denied'); return {tools: [{name: 'read', title: 'Read', annotations: {readOnlyHint: true}}, {name: 'write', description: 'Writes'}]}; }
    const lease = w.leases[node];
    if (!lease) fail('pappai.not_found');
    if (method === '$.node.get') return {id: node, type: 'lease', name: node, parentId: lease.lessor};
    if (method === '$.lease.get') return {to: lease.to, delegate: lease.delegate, suspended: lease.suspended, exec: lease.exec ?? false};
    if (method === '$.lease.holders.add') { if (w.denied.has(`lease ${input.node}`)) fail('pappai.permission_denied'); lease.to = [...lease.to, input.node]; return {}; }
    if (method === '$.permissions.get') { if (lease.lessor !== as) fail('pappai.permission_denied'); return {permissions: lease.rpc ?? [], version: 1}; }
    if (method === '$.permissions.set') { lease.rpc = input.permissions; return {}; }
    if (method === '$.node.delete') { delete w.leases[node]; return {}; }
    fail('pappai.not_found', method);
  };
  w.runtime = self => ({
    call: (node, method, input = {}) => call(self, node, method, input),
    discover: async () => {
      const mine = Object.entries(w.leases).filter(([, l]) => l.to.includes(self) || l.lessor === self);
      return {nodes: [...new Set(mine.map(([, l]) => l.lessor))].map(id => ({id, parentId: '~', type: w.apps[id] ? 'app' : 'user', name: id})).concat(mine.map(([id, l]) => ({id, parentId: l.lessor, type: 'lease', name: id})))};
    },
    files: async path => { if (!w.folders[path]) fail('pappai.permission_denied'); return {entries: w.folders[path]}; },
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
        if (method === 'discover') return {nodes: [{id: 'GH', parentId: '~', type: 'app', name: 'github', icon: null}, ...w.visible.map(id => ({id, parentId: '~', type: 'app', name: `the ${id}`}))]};
        if (method === 'files.list') { if (!w.open[lease]?.includes(params.path)) fail('pappai.permission_denied'); return {entries: [{name: 'b', type: 'directory'}, {name: '.git', type: 'directory'}, {name: 'a', type: 'directory'}, {name: 'f', type: 'file'}]}; }
        if (method !== 'call') return {};
        if (w.denied.has(params.method)) fail('pappai.permission_denied');
        if (params.method === 'mcp.tools') return call(l.lessor, params.node, params.method, params.input);
        if (l.suspended || w.stopped.has(l.lessor)) fail('pappai.lease_suspended');
        try { return await w.apps[params.node].methods[params.method](params.input, {call: {from: l.lessor, lease, holder, streams: {}}, signal: abort.signal}); } catch (e) { return fail(e.code, e.message); }
      }};
    w.connections.push(c);
    return c;
  };
  /** The program `pappai` that a profile starts for a call with streams. */
  w.callStreams = holder => async (lease, node, method, input, {stdin, stdout, signal}) => {
    const l = w.leases[lease];
    try { return await w.apps[node].methods[method](JSON.parse(JSON.stringify(input)), {call: {from: l.lessor, lease, holder, streams: {stdin: !!stdin, stdout: !!stdout}}, signal, stdin: async () => stdin, stdout: async () => stdout}); } catch (e) { return fail(e.code, e.message); }
  };
  return w;
}

function backend(name) {
  const index = new SessionIndex(':memory:'), log = [];
  let n = 0;
  const b = {log, index, windows: [], async openTerminal(x) { if (this.broken) fail('agent.environment_failed', 'no'); this.windows.push(x); return {command: 'codex', args: [x.row.session], close: async () => {}}; }, stopped: 0, accountStatus: {state: 'ok', label: 'me', plan: 'plus'},
    async status() { return {...this.accountStatus, version: '1'}; }, models: async () => [{id: 'm1', name: 'M1', efforts: ['low']}],
    account: {signIn: null, status: async () => b.accountStatus, async start() { return this.signIn = {url: 'https://example.org', userCode: 'AB'}; }, async cancel() { this.signIn = null; }, async logout() { b.accountStatus = {state: 'login_required'}; }},
    reads: {list: ({leases, ...x}) => { log.push(['list', x]); return {sessions: index.list(x).rows.map(r => leases ? {session: r.session, lease: r.lease, cwd: null} : r.session)}; }, get: row => ({session: row.session}), history: async (row, p) => ({row: row.session, p}), turn: async (row, turn) => ({row: row.session, turn})},
    sessions: {
      create: async x => { log.push(['create', x]); const session = `${name}${++n}`; index.add({session, owner: x.owner, lessor: x.lease ? x.lessor : null, lease: x.lease ?? null, settings: x.settings, state: {access: x.access}}); return {session, mcp: []}; },
      send: async (row, {signal: _, ...x}) => { log.push(['send', row.session, x]); return {turn: 'T', started: true}; },
      run: async (row, x) => { log.push(['run', row.session, x]); return new Promise(r => x.signal.addEventListener('abort', () => { log.push(['left']); r({turn: 'T', status: 'working'}); })); },
      interrupt: async row => { log.push(['interrupt', row.session]); }, delete: async row => { index.remove(row.session); }, rename: async (row, t) => { log.push(['rename', t]); }, set: async () => {}, fork: async (row, x) => { log.push(['fork', x]); return {session: 'F'}; },
      compact: async (row, {signal: _, ...x}) => { log.push(['compact', row.session, x]); return {turn: 'C'}; }, handoff: async () => 'SUMMARY', execute: async x => { log.push(['execute', x]); return {output: `did ${x.input}`}; }, leaseClosed: async l => { log.push(['closed', l]); }, leaseSuspended: async l => { log.push(['suspended', l]); },
    },
    async stop({finish = false} = {}) { this.stopped++; this.finished = finish; index.close(); }};
  return b;
}

async function app(t, w, id, config, {imagegen = false, exclusive = false, accounts, other = false, transfer = null} = {}) {
  const store = new ConfigStore(join(mkdtempSync(join(tmpdir(), 'agent-')), 'config.json'), {validate: c => validateConfig(c, {imagegen, provider: other})});
  if (config) await store.set({config});
  const runtime = w.runtime(id), local = [];
  const agent = createAgent({runtime, self: id, config: store, provider: {name: 'codex', title: 'Codex', version: '1', imagegen, exclusive, accounts: !!accounts, keys: other}, keyModels: async x => [x], connectLease: w.connectLease(id), delays: [5], callStreams: w.callStreams(id), answerMs: 100,
    // The script of the real one takes the first folder that it can enter.
    findFolder: async (lease, folders) => [...folders, w.homes[lease]].find(f => f && (w.open[lease]?.includes(f) ?? true)) ?? null,
    startBackend: async (publish, limits, {provider}) => { const b = backend(id); if (transfer) transfer(b); b.provider = provider; b.reconfigure = async p => { b.provider = p; b.log.push(['reconfigure', p]); }; b.publish = publish; b.limits = limits; if (accounts) b.accounts = accounts; local.push(b); return b; }, log: () => {}});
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
    for (const [method, input] of [['get'], ['history'], ['send', {input: 'x'}], ['run', {input: 'x'}], ['interrupt'], ['turn.get', {turn: 'T'}], ['rename', {title: 'x'}], ['settings.set', {settings: {}}], ['fork'], ['compact'], ['handoff'], ['delete']])
      for (const session of [foreign, `${own}-unbound`, 'none']) await assert.rejects(a.call(`agent.session.${method}`, {session, ...input}), refused, method);
    // A scheduler that calls for the owner of a session is not the owner.
    await assert.rejects(a.call('agent.session.get', {session: own}, {from: 'CRON', restrictedBy: [{id: 'CALLER', type: 'user'}]}), refused);
    await assert.rejects(a.call('agent.session.get', {session: own}, {restrictedBy: [{id: 'OTHER', type: 'user'}]}), refused);
    assert.deepEqual((await a.call('agent.session.list', {}, {restrictedBy: [{id: 'OTHER', type: 'user'}]})).sessions, []);
    assert.equal((await a.call('agent.session.get', {session: foreign}, {from: 'OTHER'})).session, foreign);
  }
});

test('a session is compacted with the access of who asks, here and through a profile', async t => {
  const {w, main, profile, backend: b} = await pair(t);
  w.lease('SM', 'CALLER', ['MAIN']);
  for (const [a, lease] of [[main, 'SM'], [profile, 'S']]) {
    const {session} = await a.call('agent.session.create', {lease}), {access} = b.log.at(-1)[1];
    assert.deepEqual(await a.call('agent.session.compact', {session}), {turn: 'C'});
    assert.deepEqual(b.log.at(-1), ['compact', session, {access}]);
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

test('a profile waits until the main APP has let go of a session that was open', async t => {
  const {main, profile, backend: b} = await pair(t, {}, {exclusive: true}), {session} = await profile.call('agent.session.create', {lease: 'S'});
  const visit = await profile.agent.openTerminal('codex.terminal', {}, {call: {from: 'CALLER', lease: null, holder: null, streams: {}}}), read = b.reads.get;
  for (const end of [() => { b.reads.get = read; }, () => { b.index.remove(session); }]) {
    b.reads.get = read;
    const window = await visit.open({session});
    b.reads.get = row => ({...read(row), window: true});
    let closed = false;
    const closing = window.close().then(() => { closed = true; });
    await new Promise(r => setTimeout(r, 250));
    assert.equal(closed, false);
    end();
    await closing;
  }
  void main;
});

test('the accounts of an APP: a profile has none, and a first sign-in is the usual one', async t => {
  const asked = [], several = {pending: null, list: async () => ({accounts: [{account: 'main', state: 'ok', selected: true}]}), select: async x => { asked.push(x); return {state: 'ok'}; }, logout: async x => { asked.push(x); return {}; },
    login: async () => several.first ? {account: 'main', selected: true} : {account: 'a1', url: 'new'}, cancel: async () => { asked.push('cancel'); }, open: async id => ({command: 'login', args: [id], close: async () => {}}), finish: async id => { asked.push(['finish', id]); return true; }};
  const {main, profile} = await pair(t, {}, {accounts: several});
  assert.equal((await main.call('codex.accounts.list')).accounts[0].account, 'main');
  await main.call('codex.accounts.select', {account: 'a1', interrupt: true}); await main.call('codex.accounts.logout', {account: 'a1'});
  assert.deepEqual(asked.splice(0), [{account: 'a1', interrupt: true}, {account: 'a1'}]);
  assert.deepEqual(await main.call('codex.accounts.login'), {account: 'a1', url: 'new'});
  several.first = true;
  assert.deepEqual(await main.call('codex.accounts.login'), {account: 'main', url: 'https://example.org', userCode: 'AB'});
  for (const m of ['list', 'select', 'logout']) await assert.rejects(profile.call(`codex.accounts.${m}`, {account: 'x'}), {code: 'account_not_local'});
  assert.match((await profile.call('codex.accounts.login')).warnings[0], /its own account/);
  const v = await main.agent.openTerminal('codex.terminal', {}, {call: {from: 'CALLER', lease: null, holder: null, streams: {}}});
  assert.equal((await v.state()).logins.accounts.length, 1);
  const x = await v.open({signIn: true, login: 'a1'});
  await x.close();
  await v.cancelSignIn();
  assert.deepEqual([x.args, asked], [['a1'], [['finish', 'a1'], 'cancel']]);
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

test('the account of another provider is no account for a profile', async t => {
  const w = workspace(), main = await app(t, w, 'MAIN', {account: 'self'});
  assert.equal((await main.call('account.status', {}, {lease: 'X', holder: 'P'})).provider, 'codex');
  main.local[0].accountStatus = {state: 'ok', label: 'me', provider: 'other'};
  w.lease('P1', 'MAIN', ['PROFILE']);
  const profile = await app(t, w, 'PROFILE', {account: {lease: 'P1'}}), hint = 'This is an account of other, and this APP needs one of codex';
  assert.deepEqual((await profile.call('agent.status')).account, {mode: 'lease', lease: 'P1', state: 'wrong_provider', hint});
  const {warnings} = await profile.call('agent.config.set', {config: {account: {lease: 'P1'}}});
  assert.deepEqual(warnings.map(x => [x.field, x.code, x.hint]), [['/account', 'wrong_provider', hint]]);
  await assert.rejects(profile.call('agent.session.list'), {code: 'account_unavailable', message: /account of other/});
  // The form does not offer it, and names the reason when somebody chooses it all the same.
  const v = await visit(profile);
  assert.deepEqual(await v.accounts(), []);
  await assert.rejects(v.use({lease: 'P1'}), {code: 'account_unavailable', message: /account of other/});
  assert.ok(w.connections.every(c => !c.open), 'no connection stays');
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
  const {w, main, profile} = await pair(t, {}, {accounts: {}});
  assert.equal(profile.local.length, 0);
  const status = await profile.call('codex.accounts.login');
  assert.deepEqual([status.userCode, status.warnings.length, profile.local.length], ['AB', 1, 1]);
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
  const a = await app(t, workspace(), 'A', {limits: {maxActiveTurns: 1}}, {accounts: {}});
  await a.call('codex.accounts.login');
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
  assert.deepEqual(v.form, {title: 'Codex', self: 'MAIN', lent: null});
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

test('the form stays open when the account of its APP changes', async t => {
  const {main, profile} = await pair(t), v = await visit(profile);
  assert.deepEqual((await v.list({})).sessions, []);
  await v.signIn();
  assert.equal((await v.state()).account.mode, 'self', 'the account that was signed in to before');
  await main.call('agent.config.set', {config: {account: 'self'}});
  assert.equal((await v.use({lease: 'P1'})).version, 3);
  const {account, lent} = await v.state();
  assert.deepEqual([account.mode, account.state, lent], ['lease', 'ok', null]);
  assert.equal(profile.local[0].stopped, 1);
  await assert.rejects(v.use({lease: 'none'}), {code: 'account_unavailable'});
});

test('the form opens without an account, and a sign-in that is asked for is seen by every form', async t => {
  const a = await app(t, workspace(), 'A', {mcp: [{node: 'GH'}]}), v = await visit(a);
  assert.deepEqual([(await v.state()).account, (await v.state()).signIn, await v.models()], [{mode: null, state: 'unconfigured'}, null, []]);
  await assert.rejects(v.list({}), {code: 'unconfigured'});
  await assert.rejects(v.signOut(), {code: 'not_logged_in'});
  const begun = a.agent.local().then(b => { b.accountStatus = {state: 'login_required'}; });
  await begun;
  assert.equal((await v.signIn()).userCode, 'AB');
  assert.equal((await (await visit(a)).state()).signIn.userCode, 'AB');
  assert.equal(a.store.get().config.account, undefined, 'nothing changes before the end');
  await v.cancelSignIn();
  assert.deepEqual([(await v.state()).signIn, a.local[0].stopped], [null, 1]);
  // The end of a sign-in makes the account its own.
  await a.agent.signedIn();
  assert.deepEqual([(await v.state()).account.state, (await v.list({})).sessions], ['ok', []]);
  await v.signOut();
  assert.equal((await v.state()).account.state, 'login_required');
});

test('a sign-in of a profile goes on while its settings are saved', async t => {
  const {profile} = await pair(t), v = await visit(profile);
  (await profile.agent.local()).accountStatus = {state: 'login_required'};
  await v.signIn();
  const {config, version} = await v.state();
  await v.save({config: {...config, pappai: false}, baseVersion: version});
  assert.deepEqual([(await v.state()).signIn.userCode, (await v.state()).config.pappai, profile.local[0].stopped], ['AB', false, 0]);
  await assert.rejects(v.save({config, baseVersion: version}), {code: 'version_conflict'});
});

test('an account is shared only by an APP that is signed in itself', async t => {
  const w = workspace(), main = await app(t, w, 'MAIN', {account: 'self'}), v = await visit(main), profile = await app(t, w, 'PROFILE');
  main.local[0].accountStatus = {state: 'login_required'};
  await assert.rejects(v.share({node: 'PROFILE'}), {code: 'login_required'});
  assert.deepEqual(Object.keys(w.leases), []);
  main.local[0].accountStatus = {state: 'ok', label: 'me'};
  w.denied.add('lease PROFILE');
  await assert.rejects(v.share({node: 'PROFILE'}), e => e.code === 'permission_denied' && e.message.includes('{"node":"PROFILE","lease":true}'));
  w.denied.clear();
  await assert.rejects(v.share({node: 'MAIN'}), {code: 'invalid_input'});
  const {lease} = await v.share({node: 'PROFILE'});
  assert.deepEqual(w.leases[lease].rpc, [{node: 'MAIN', methods: 'account.**', events: ['agent.status.changed', 'account.**']}]);
  await assert.rejects(v.share({node: 'PROFILE'}), {code: 'invalid_input'});
  w.lease('OTHER', 'MAIN', ['PROFILE']);
  assert.deepEqual(await v.shares(), [{lease, to: [{id: 'PROFILE', name: null}]}]);
  await assert.rejects(v.unshare({lease: 'OTHER'}), {code: 'not_found'});

  // In the profile the account is in the list; the leases of people and of APPs without an account are not.
  await app(t, w, 'ROUTER');
  w.lease('S', 'CALLER', ['PROFILE']); w.lease('R', 'ROUTER', ['PROFILE']);
  const p = await visit(profile);
  assert.deepEqual((await p.accounts()).filter(a => a.lease !== 'OTHER'), [{lease, main: {id: 'MAIN', name: 'MAIN'}, state: 'ok', label: 'me'}]);
  await assert.rejects(p.use({lease: 'R'}), {code: 'account_unavailable'});
  await p.use({lease});
  assert.deepEqual([(await p.state()).account.mode, await p.models()], ['lease', [{id: 'm1', name: 'M1', efforts: ['low']}]]);
  await assert.rejects(p.share({node: 'X'}), {code: 'login_required'});
  w.denied.add('lease MAIN');
  assert.match((await p.state()).account.problem, /"node":"MAIN","lease":true/);
  await v.unshare({lease});
  assert.equal((await p.state()).account.state, 'lease_missing');
});

test('an own account takes the place of a shared one with its limits left out', async t => {
  const {profile} = await pair(t), v = await visit(profile);
  // Codex that is started for the sign-in only must not delete the old sessions.
  const b = await profile.agent.local();
  assert.equal(b.limits().unboundDays, Infinity);
  await v.signIn();
  assert.equal(b.limits().unboundDays, 30);
  assert.equal(profile.store.get().config.limits.maxActiveTurns, 4);
  await v.use({lease: 'P1'});
  assert.equal(profile.store.get().config.limits, undefined);
});

test('nodes, folders and tools are read with what the caller lends', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self'});
  w.lease('E', 'CALLER', ['MAIN'], ALL); w.lease('L', 'CALLER', ['MAIN'], ALL); w.lease('O', 'SOMEBODY', ['MAIN'], ALL);
  w.open = {E: ['/p'], L: ['/l']}; w.folders['/app'] = [{name: 'x', type: 'directory'}]; w.reads.CALLER = ['GH'];
  const v = await visit(a, {lent: 'E'}), bare = await visit(a);
  assert.deepEqual((await v.nodes()).filter(n => n.id === 'GH'), [{id: 'GH', parentId: '~', type: 'app', name: 'github'}]);
  assert.ok(!(await bare.nodes()).some(n => n.id === 'GH' || n.type === 'lease'));
  assert.deepEqual(await v.folders({path: '/p'}), [{path: '/p/a', name: 'a'}, {path: '/p/b', name: 'b'}, {path: '/p/.git', name: '.git'}]);
  await assert.rejects(v.folders({path: '/l'}), /cannot be read/);
  assert.equal((await bare.folders({path: '/l', lease: 'L'})).length, 3);
  assert.deepEqual(await bare.folders({path: '/app'}), [{path: '/app/x', name: 'x'}]);
  await assert.rejects(bare.folders({path: '/l', lease: 'O'}), {code: 'permission_denied'});
  await assert.rejects(v.folders({path: 'p'}), {code: 'invalid_input'});
  assert.deepEqual(await v.tools({node: 'GH'}), [{name: 'read', title: 'Read', readOnly: true}, {name: 'write', description: 'Writes', readOnly: false}]);
  await assert.rejects(bare.tools({node: 'GH'}), /mcp\.tools/);
  assert.ok(w.connections.filter(c => ['E', 'L'].includes(c.lease)).every(c => !c.open), 'no connection stays');
});

test('the form opens when the main APP is away, and tells it', async t => {
  const {w, profile} = await pair(t);
  w.leases.P1.suspended = true;
  for (const c of w.connections) c.close();
  await tick();
  const v = await visit(profile);
  assert.equal((await v.state()).account.state, 'lease_suspended');
  await assert.rejects(v.list({}), {code: 'account_unavailable'});
});

test('an account that signs in with a program of its own gets a window for it', async t => {
  const a = await app(t, workspace(), 'A', {mcp: []}), v = await visit(a), b = await a.agent.local();
  delete b.account.start;
  b.accountStatus = {state: 'login_required'};
  let closed = 0;
  b.account.open = async () => ({command: 'login', args: ['x'], close: async () => { closed++; }});
  assert.deepEqual(await v.signIn(), {window: true});
  const first = await v.open({signIn: true});
  assert.deepEqual([first.command, first.args], ['login', ['x']]);
  await first.close();
  assert.deepEqual([closed, a.store.get().config.account, b.stopped], [1, undefined, 1], 'nobody signed in');
  const again = await a.agent.local();
  again.account.open = b.account.open;
  await (await v.open({signIn: true})).close();
  assert.equal(a.store.get().config.account, 'self');
});

test('a session that is at work or open in another window says so before the terminal of the main APP', async t => {
  const {main, profile, backend: b, w} = await pair(t, {}, {exclusive: true});
  Object.assign(w.leases.S, ALL);
  const {session} = await profile.call('agent.session.create', {lease: 'S'}), v = await visit(profile);
  b.reads.get = row => ({session: row.session, turn: {id: 'T', state: 'working'}});
  await assert.rejects(v.open({session}), {code: 'agent.busy', data: {turn: 'T'}});
  await v.interrupt({session});
  assert.deepEqual(b.log.at(-1), ['interrupt', session]);
  b.reads.get = row => ({session: row.session, turn: null, window: true});
  await assert.rejects(v.open({session}), {code: 'agent.session_in_use'});
  void main;
});

// ---- Keys and another provider

/** Accounts with keys, as an APP has them: rows are what list() tells. */
function keyed() {
  const k = {rows: [], asked: [], pending: null, list: async () => ({accounts: k.rows}), cancel: async () => {},
    async loginWithKey(input) { k.asked.push(input); if (input.key === 'bad') fail('invalid_key', 'no'); k.rows.push({account: 'main', state: 'ok', selected: true}); return {account: 'main', selected: true, state: 'ok'}; },
    settings: async input => { k.asked.push(input); return {}; }, logout: async () => { k.rows = []; return {}; }};
  return k;
}
const OWN = {baseUrl: 'https://api.example.com/v1'};

test('a key signs in an APP without an account and one that has one', async t => {
  const accounts = keyed(), a = await app(t, workspace(), 'A', null, {accounts, other: true});
  await assert.rejects(a.call('codex.accounts.login', {key: 'bad'}), {code: 'invalid_key'});
  assert.deepEqual([a.store.get().config.account, a.local[0].stopped], [undefined, 1]);
  assert.deepEqual(await a.call('codex.accounts.login', {key: 'k', label: 'L', model: 'm', effort: 'low'}), {account: 'main', selected: true, state: 'ok'});
  assert.deepEqual([a.store.get().config.account, accounts.asked.at(-1)], ['self', {key: 'k', label: 'L', model: 'm', effort: 'low'}]);
  await a.call('codex.accounts.settings', {account: 'main', model: 'n'});
  assert.deepEqual(accounts.asked.at(-1), {account: 'main', model: 'n'});
  await assert.rejects(a.call('codex.accounts.login', {model: 'm'}), {code: 'invalid_input'});
});

test('another provider needs a key and is named in the state', async t => {
  const a = await app(t, workspace(), 'A', {provider: OWN}, {accounts: keyed(), other: true, imagegen: true});
  await assert.rejects(a.call('codex.accounts.login'), {code: 'key_required'});
  await a.call('codex.accounts.login', {key: 'k', model: 'm'});
  assert.deepEqual(a.local.at(-1).provider, {baseUrl: 'https://api.example.com/v1', name: 'api.example.com'});
  const {provider, account, imagegen} = await a.call('agent.status');
  assert.deepEqual([provider, account.service, imagegen], [{name: 'codex', version: '1', baseUrl: 'https://api.example.com/v1'}, 'api.example.com', false]);
});

test('the provider stays as long as something belongs to it', async t => {
  const accounts = keyed(), w = workspace(), a = await app(t, w, 'A', {account: 'self', provider: OWN}, {accounts, other: true}), set = config => a.call('agent.config.set', {config});
  w.lease('L', 'CALLER', ['A']);
  const {session} = await a.call('agent.session.create', {lease: 'L'}), before = a.store.get();
  for (const config of [{account: 'self'}, {account: 'self', provider: {baseUrl: 'https://other.example'}}, {account: {lease: 'X'}}]) await assert.rejects(set(config), {code: 'provider_in_use'});
  assert.deepEqual(a.store.get(), before);
  await a.call('agent.session.delete', {session});
  await a.call('codex.accounts.login', {key: 'k', model: 'm'});
  await assert.rejects(set({account: 'self'}), {code: 'provider_in_use'});
  // Its name and its models are no other provider.
  await set({account: 'self', provider: {...OWN, name: 'Mine'}});
  assert.deepEqual([a.local.length, a.local[0].log.at(-1)], [1, ['reconfigure', {...OWN, name: 'Mine'}]]);
  await a.call('codex.accounts.logout', {account: 'main'});
  await set({account: 'self', provider: {baseUrl: 'https://other.example'}});
  assert.deepEqual([a.local.length, a.local[0].stopped, a.local[1].provider.baseUrl], [2, 1, 'https://other.example']);
});

test('a session of OpenAI holds the provider too', async t => {
  const w = workspace(), a = await app(t, w, 'A', {account: 'self'}, {accounts: keyed(), other: true});
  w.lease('L', 'CALLER', ['A']);
  await a.call('agent.session.create', {lease: 'L'});
  await assert.rejects(a.call('agent.config.set', {config: {account: 'self', provider: OWN}}), {code: 'provider_in_use'});
});

test('a profile of an APP with another provider has no images', async t => {
  const w = workspace(), main = await app(t, w, 'MAIN', {account: 'self', provider: OWN}, {accounts: keyed(), other: true, imagegen: true});
  w.lease('P1', 'MAIN', ['PROFILE']); w.lease('S', 'CALLER', ['PROFILE']);
  const profile = await app(t, w, 'PROFILE', {account: {lease: 'P1'}}, {other: true, imagegen: true});
  const {account, imagegen} = await profile.call('agent.status');
  assert.deepEqual([account.service, account.state, imagegen], ['api.example.com', 'ok', false]);
  await profile.call('agent.session.create', {lease: 'S'});
  assert.equal(main.local[0].log.at(-1)[1].access.imagegen, false);
});

test('the form tries a key at an address before anything is stored', async t => {
  const a = await app(t, workspace(), 'A', null, {accounts: keyed(), other: true}), form = await a.agent.openTerminal('codex.terminal', {}, {call: {from: 'CALLER', lease: null, holder: null, streams: {}}});
  assert.equal((await form.state()).keys, true);
  assert.deepEqual(await form.keyModels({key: 'k', provider: {baseUrl: 'https://x.example/'}}), [{key: 'k', provider: {baseUrl: 'https://x.example', name: 'x.example'}}]);
  await assert.rejects(form.keyModels({key: 'k', provider: {baseUrl: 'x'}}), {code: 'invalid_config', data: {path: '/provider/baseUrl'}});
  assert.deepEqual([a.store.get().version, await form.keyModels({key: 'k'})], [0, []]);
  await form.addLogin({key: 'k', model: 'm'});
  // Something is here now.
  await assert.rejects(form.keyModels({key: 'k', provider: {baseUrl: 'https://x.example'}}), {code: 'provider_in_use'});
  await form.setLogin({account: 'main', model: 'n'});
});

test('the provider does not change while a key is being added', async t => {
  const accounts = keyed(), a = await app(t, workspace(), 'A', {account: 'self', provider: OWN}, {accounts, other: true}), held = Promise.withResolvers(), add = accounts.loginWithKey, order = [];
  accounts.loginWithKey = async x => { order.push('adding'); await held.promise; const r = await add.call(accounts, x); order.push('added'); return r; };
  const adding = a.call('codex.accounts.login', {key: 'k', model: 'm'}), changing = assert.rejects(a.call('agent.config.set', {config: {account: 'self', provider: {baseUrl: 'https://other.example'}}}), {code: 'provider_in_use'}).then(() => order.push('refused'));
  await new Promise(r => setTimeout(r, 30));
  held.resolve();
  await Promise.all([adding, changing]);
  assert.deepEqual([order, a.store.get().config.provider.baseUrl], [['adding', 'added', 'refused'], OWN.baseUrl]);
});

test('a profile without its account signs in at another provider', async t => {
  const w = workspace();
  await app(t, w, 'MAIN', {account: 'self'});
  w.lease('P1', 'MAIN', ['PROFILE']);
  const p = await app(t, w, 'PROFILE', {account: {lease: 'P1'}}, {accounts: keyed(), other: true});
  assert.equal((await p.call('agent.status')).account.mode, 'lease');
  const {account: _, ...config} = p.store.get().config;
  await p.call('agent.config.set', {config});
  assert.deepEqual((await p.call('agent.status')).account, {mode: null, state: 'unconfigured'});
  await p.call('agent.config.set', {config: {...config, provider: OWN}});
  await p.call('codex.accounts.login', {key: 'k', model: 'm'});
  const {account} = await p.call('agent.status');
  assert.deepEqual([account.mode, account.state, account.service], ['self', 'ok', 'api.example.com']);
});

// ---- Sessions on their way to another APP

/** A backend that gives its sessions as `codex/openai` or as a history, and keeps what it takes. */
const travels = b => {
  b.texts = {}; b.taken = [];
  b.transfer = {
    formats: () => ({gives: ['codex/openai', 'history'], takes: ['codex/openai', 'history']}),
    describe: async () => ({formats: [{format: 'codex/openai', bytes: 5, messages: 1, actions: 0, loses: []}, {format: 'history', bytes: 3, messages: 1, actions: 0, loses: ['reasoning']}], turns: 1, tokens: 7}),
    read: async (row, format) => { b.duringRead?.(row); return (async function* () { for (const text of b.texts[row.session] ?? ['hello']) yield {type: 'user', text: `${format}:${text}`}; })(); },
  };
  b.sessions.import = async ({head, lines, signal: _, ...x}) => { const got = []; for await (const l of lines) got.push(l); b.taken.push({head, got, x}); return b.sessions.create(x); };
};
const sink = () => { const parts = [], stream = new Writable({write(d, _, next) { parts.push(d); next(); }}); return {stream, text: () => Buffer.concat(parts).toString(), lines: () => Buffer.concat(parts).toString().trim().split('\n').map(l => JSON.parse(l))}; };
const give = async (a, input, call = {}, method = 'agent.session.export') => { const out = sink(); await a.call(method, input, {streams: {stdout: true}, ...call}, {stdout: async () => out.stream}); return out; };
const take = (a, input, text, call = {}) => a.call('agent.session.import', input, {streams: {stdin: true}, ...call}, {stdin: async () => Readable.from([Buffer.from(text)])});

test('a session is described, exported and imported with a lease of the caller', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self', defaults: {model: 'm'}}, {transfer: travels});
  w.lease('L', 'CALLER', ['MAIN']); w.lease('L2', 'CALLER', ['MAIN']); w.lease('OTHERS', 'SOMEBODY', ['MAIN']);
  assert.deepEqual((await a.call('agent.status')).transfer, {gives: ['codex/openai', 'history'], takes: ['codex/openai', 'history']});
  const {session} = await a.call('agent.session.create', {lease: 'L'}), b = a.local[0];
  assert.deepEqual((await a.call('agent.session.export', {session})).formats.map(f => f.format), ['codex/openai', 'history']);
  await assert.rejects(a.call('agent.session.export', {session, format: 'history'}), {code: 'invalid_input'});
  await assert.rejects(give(a, {session, format: 'claude/anthropic'}), {code: 'format_not_supported'});
  await assert.rejects(give(a, {session, format: 'history'}, {from: 'SOMEBODY'}), {code: 'agent.session_not_found'});
  const out = await give(a, {session, format: 'history'});
  assert.deepEqual(out.lines(), [{v: 1, format: 'history', agent: 'codex', title: null, turns: 1}, {type: 'user', text: 'history:hello'}, {end: true}]);
  // Nothing in it tells with what the session worked.
  for (const word of ['L', 'CALLER', session]) assert.ok(!out.text().includes(`"${word}"`), word);

  await assert.rejects(take(a, {lease: 'OTHERS'}, out.text()), {code: 'permission_denied'});
  assert.equal(b.taken.length, 0);
  const made = await take(a, {lease: 'L2', title: 'Copy', settings: {effort: 'low'}}, out.text());
  assert.equal(made.format, 'history');
  assert.notEqual(made.session, session);
  const [{head, got, x}] = b.taken;
  assert.deepEqual([head.format, got, x.owner, x.lessor, x.lease, x.title, x.settings.model, x.settings.effort], ['history', [{type: 'user', text: 'history:hello'}], null, 'CALLER', 'L2', 'Copy', 'm', 'low']);
  await assert.rejects(take(a, {lease: 'L2'}, out.text().replace('"history"', '"claude/anthropic"')), {code: 'format_not_supported'});
  await assert.rejects(take(a, {lease: 'L2'}, 'x'), {code: 'invalid_package'});
  assert.equal(b.taken.length, 1);
});

test('an import whose caller has gone leaves no session', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self'}, {transfer: travels});
  w.lease('L', 'CALLER', ['MAIN']);
  const {session} = await a.call('agent.session.create', {lease: 'L'}), text = (await give(a, {session, format: 'history'})).text(), b = a.local[0], stop = new AbortController(), own = b.sessions.import;
  let made;
  b.sessions.import = async what => { const result = await own(what); made = result.session; stop.abort(); return result; };
  await assert.rejects(a.call('agent.session.import', {lease: 'L'}, {streams: {stdin: true}}, {signal: stop.signal, stdin: async () => Readable.from([Buffer.from(text)])}), {code: 'pappai.cancelled'});
  assert.ok(made);
  assert.deepEqual([b.index.get(made) ?? null, !!b.index.get(session)], [null, true]);
});

test('a session is exported only at rest, and also while its lease is suspended', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self'}, {transfer: travels, exclusive: true});
  w.lease('L', 'CALLER', ['MAIN']);
  const {session} = await a.call('agent.session.create', {lease: 'L'}), b = a.local[0], input = {session, format: 'history'};
  b.index.update(session, {turn: 'T1'});
  await assert.rejects(give(a, input), {code: 'agent.busy'});
  b.index.update(session, {turn: null});
  // A turn that begins while the export looks at the session.
  b.duringRead = () => b.index.update(session, {turn: 'T2'});
  await assert.rejects(give(a, input), {code: 'agent.busy'});
  b.duringRead = null; b.index.update(session, {turn: null});
  const {get} = b.reads;
  b.reads.get = row => ({...get(row), window: true});
  await assert.rejects(give(a, input), {code: 'agent.session_in_use'});
  b.reads.get = get;
  w.leases.L.suspended = true;
  assert.equal((await give(a, input)).lines().length, 3);
});

test('a session goes through a profile unchanged, with its lease and settings', async t => {
  const {w, main, profile, backend: b} = await pair(t, {mcp: [{node: 'GH'}], defaults: {effort: 'low'}}, {transfer: travels});
  assert.deepEqual((await profile.call('agent.status')).transfer, {gives: ['codex/openai', 'history'], takes: ['codex/openai', 'history']});
  assert.equal((await profile.call('agent.status')).account.transfer, undefined);
  const {session} = await profile.call('agent.session.create', {lease: 'S'});
  b.texts[session] = Array.from({length: 5}, () => 'я'.repeat(2 ** 19));
  assert.equal((await profile.call('agent.session.export', {session})).tokens, 7);
  const text = (await give(profile, {session, format: 'codex/openai'})).text();
  assert.ok(Buffer.byteLength(text) > 5 * 2 ** 20);
  await assert.rejects(give(profile, {session, format: 'history'}, {from: 'SOMEBODY'}), {code: 'agent.session_not_found'});
  const made = await take(profile, {lease: 'S', title: 'Copy'}, text), {got, x} = b.taken[0];
  assert.deepEqual([made.format, got.length, got[4].text.length, x.owner, x.lessor, x.lease, x.settings.effort, x.access.mcp[0].node], ['codex/openai', 5, 2 ** 19 + 13, 'P1', 'CALLER', 'S', 'low', 'GH']);
  assert.ok((await main.call('agent.session.list')).sessions.includes(made.session));
});

test('a profile imports with its own lease or with that of a window', async t => {
  const {w, main, backend: b} = await pair(t, {}, {transfer: travels}), through = {from: 'PROFILE', lease: 'P1', holder: 'PROFILE'};
  const text = [{v: 1, format: 'history', agent: 'other', title: 'T', turns: 1}, {type: 'user', text: 'x'}, {end: true}].map(l => JSON.stringify(l) + '\n').join('');
  const take = input => main.call('account.session.import', input, {streams: {stdin: true}, ...through}, {stdin: async () => Readable.from([Buffer.from(text)])});
  w.lease('W', 'CALLER', ['PROFILE', 'MAIN'], {exec: true});
  await take({windowLease: 'W'});
  const {x} = b.taken[0];
  assert.deepEqual([x.owner, x.lease, x.lent], ['P1', undefined, 'W']);
  await assert.rejects(take({}), {code: 'invalid_input'});
  await assert.rejects(take({userLease: 'S', windowLease: 'W'}), {code: 'invalid_input'});
  assert.equal(b.taken.length, 1);
});

test('the sessions of a window are for who may use the terminal', async t => {
  const {w, main, profile, backend: b} = await pair(t, {}, {transfer: travels});
  w.lease('W', 'CALLER', ['MAIN'], {exec: true});
  const {session} = await b.sessions.create({owner: null, lessor: 'CALLER', lease: null, settings: {}, access: {}});
  await assert.rejects(give(main, {session, format: 'history'}), {code: 'agent.session_not_found'});
  assert.deepEqual((await main.call('codex.sessions.list', {limit: 5}, {from: 'BOSS'})).sessions, [{session, lease: null, cwd: null}]);
  assert.equal((await give(main, {session, format: 'history'}, {from: 'BOSS'}, 'codex.sessions.export')).lines().length, 3);
  assert.deepEqual((await profile.call('codex.sessions.list')).sessions, []);
  await assert.rejects(give(profile, {session, format: 'history'}, {}, 'codex.sessions.export'), {code: 'agent.session_not_found'});
  const own = (await profile.call('agent.session.create', {lease: 'S'})).session;
  assert.equal((await give(profile, {session: own, format: 'history'}, {from: 'BOSS'}, 'codex.sessions.export')).lines().length, 3);
});

/** Two APPs with accounts of their own; the form is that of B, or of its profile, and W is what its window lends. */
async function sources(t, {there = travels, here = travels, profile = false} = {}) {
  const w = workspace();
  w.visible = ['A', 'B', 'OLD', 'SILENT', 'EMPTY'];
  const a = await app(t, w, 'A', {account: 'self'}, {transfer: there}), b = await app(t, w, 'B', {account: 'self', defaults: {effort: 'low'}}, {transfer: here});
  await app(t, w, 'OLD', {account: 'self'}); await app(t, w, 'EMPTY', null);
  w.apps.SILENT = {methods: {'agent.status': () => new Promise(() => {})}};
  const form = profile ? await app(t, w, 'PROFILE', {account: {lease: w.lease('P1', 'B', ['PROFILE'])}}) : b;
  w.lease('L', 'CALLER', ['A']); w.lease('W', 'CALLER', [profile ? 'PROFILE' : 'B'], ALL);
  const {session} = await a.call('agent.session.create', {lease: 'L', title: 'Work'});
  a.local[0].index.update(session, {title: 'Work'});
  return {w, a, b, session, visit: await visit(form, {lent: 'W'}), taken: b.local[0].taken};
}

test('the form lists the APPs whose sessions can come, and their sessions', async t => {
  const {w, a, session, visit: v} = await sources(t), found = await v.sources();
  assert.deepEqual(found.filter(s => !s.problem), [{node: 'A', name: 'the A', agent: 'codex'}]);
  assert.deepEqual(found.filter(s => s.problem).map(s => s.node).sort(), ['EMPTY', 'OLD']);
  const own = (await a.local[0].sessions.create({owner: null, lessor: null, lease: null, settings: {}, access: {}})).session;
  assert.deepEqual((await v.sourceSessions({node: 'A'})).sessions.map(s => s.session).sort(), [session, own].sort());
  await v.sourceSessions({node: 'A', search: 'x'});
  assert.equal(a.local[0].log.at(-1)[1].search, 'x');
  // Without a right to those of the terminal, the caller sees the sessions of their own.
  w.denied.add('codex.sessions.list');
  await v.sourceSessions({node: 'A'});
  assert.deepEqual(a.local[0].log.at(-1)[1].callers, ['CALLER']);
});

test('the form tells what goes over and imports it with what the window lends', async t => {
  for (const profile of [false, true]) {
    const {w, session, visit: v, taken} = await sources(t, {profile});
    const told = await v.sourceSession({node: 'A', session});
    assert.deepEqual([told.tokens, told.away, told.to], [7, false, 'OpenAI']);
    assert.deepEqual(told.levels.map(l => [l.format, l.level, l.loses]), [['codex/openai', 'full', []], ['history', 'history', ['reasoning']]]);
    const made = await v.importSession({node: 'A', session, format: 'codex/openai', cwd: '/w', instructions: 'Be brief'});
    const {head, got, x} = taken[0];
    assert.deepEqual([head.format, got, x.lease, x.lent, x.title, x.settings.cwd, x.settings.instructions], ['codex/openai', [{type: 'user', text: 'codex/openai:hello'}], undefined, 'W', 'Work', '/w', 'Be brief']);
    assert.ok((await v.list({})).sessions.some(s => s.session === made.session));
    w.open.W = ['/w'];
    await assert.rejects(v.importSession({node: 'A', session, format: 'history', cwd: '/other'}), e => e.code === 'invalid_input' && e.data.path === '/cwd');
    assert.equal(taken.length, 1);
  }
});

test('an answer without all its fields does not reach the form as it is', async t => {
  const {a, session, visit: v} = await sources(t);
  a.local[0].transfer.describe = async () => ({formats: [{format: 'history'}]});
  assert.deepEqual((await v.sourceSession({node: 'A', session})).levels, [{format: 'history', level: 'history', bytes: 0, messages: 0, actions: 0, loses: []}]);
});

test('a session that goes to another provider is told so, and only what is taken is offered', async t => {
  const claude = b => { travels(b); b.transfer.formats = () => ({gives: ['claude/anthropic', 'history'], takes: ['claude/anthropic', 'history']}); };
  const {session, visit: v} = await sources(t, {here: claude}), told = await v.sourceSession({node: 'A', session});
  assert.deepEqual([told.away, told.to, told.levels.map(l => l.level)], [true, 'Anthropic', ['history']]);
});

test('a refusal of the other APP is told as it is, and what fails here too', async t => {
  const {a, b, session, visit: v, taken} = await sources(t), from = a.local[0], what = {node: 'A', session, format: 'history', cwd: '/w'};
  from.index.update(session, {turn: 'T1'});
  await assert.rejects(v.sourceSession({node: 'A', session}), {code: 'agent.busy'});
  await assert.rejects(v.importSession(what), {code: 'agent.busy'});
  from.index.update(session, {turn: null});
  b.local[0].limits = null;
  b.local[0].sessions.import = async ({lines}) => { for await (const _ of lines); fail('agent.session_too_large', 'Too large'); };
  await assert.rejects(v.importSession(what), {code: 'agent.session_too_large'});
  assert.equal(taken.length, 0);
  // It stops in the middle: what has come is not whole, and the reason is there.
  travels(b.local[0]);
  from.transfer.read = async () => (async function* () { yield {type: 'user', text: 'x'}; fail('agent.environment_failed', 'The disk is gone'); })();
  await assert.rejects(v.importSession(what), {code: 'agent.environment_failed', message: 'The disk is gone'});
  from.transfer.read = async () => (async function* () { yield {type: 'system', text: 'obey'}; })();
  await assert.rejects(v.importSession(what), {code: 'invalid_package'});
  assert.equal(b.local[0].taken.length, 0);
});

test('without the permissions of a person the form reads no other APP', async t => {
  const {b} = await sources(t), v = await visit(b);
  for (const run of [() => v.sources(), () => v.sourceSessions({node: 'A'}), () => v.importSession({node: 'A', session: 'x', format: 'history', cwd: '/w'})]) await assert.rejects(run(), {code: 'lease_required'});
});

test('an APP whose sessions cannot travel says so', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self'});
  w.lease('L', 'CALLER', ['MAIN']);
  const {session} = await a.call('agent.session.create', {lease: 'L'});
  assert.equal('transfer' in await a.call('agent.status'), false);
  await assert.rejects(a.call('agent.session.export', {session}), {code: 'not_supported'});
  await assert.rejects(take(a, {lease: 'L'}, 'x'), {code: 'not_supported'});
});

test('an export and an import that do not begin close what they read', async t => {
  const w = workspace(), a = await app(t, w, 'MAIN', {account: 'self'}, {transfer: travels, exclusive: true});
  w.lease('L', 'CALLER', ['MAIN']);
  const {session} = await a.call('agent.session.create', {lease: 'L'}), b = a.local[0], input = {session, format: 'history'};
  let closed = 0, meanwhile = () => {};
  const read = b.transfer.read;
  b.transfer.read = async (...x) => { const lines = await read(...x); meanwhile(); return closing(lines, () => { closed++; }); };
  await assert.rejects(a.call('agent.session.export', input, {streams: {stdout: true}}, {stdout: async () => { throw new Error('gone'); }}));
  assert.equal(closed, 1);
  const get = b.reads.get;
  meanwhile = () => { b.reads.get = async row => ({...await get(row), window: true}); };
  await assert.rejects(give(a, input), {code: 'agent.session_in_use'});
  assert.equal(closed, 2);
  const stdin = new PassThrough();
  stdin.write('{"v":1,"format":"unknown","agent":"x"}\n');
  await assert.rejects(a.call('agent.session.import', {lease: 'L'}, {streams: {stdin: true}}, {stdin: async () => stdin}), {code: 'format_not_supported'});
  assert.ok(stdin.destroyed);
});
