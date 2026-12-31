import assert from 'node:assert/strict';
import test from 'node:test';
import { testScreen } from '@flinbein/pappai-tui/testing';
import { MethodError } from '../src/runtime.mjs';
import { openForm } from '../src/terminal-form/app.mjs';
import { folderTree } from '../src/terminal-form/center.mjs';
import { Draft, toConfig } from '../src/terminal-form/settings.mjs';

const LEASE = {id: 'L', name: 'work', lessorName: 'Ann'}, sleep = ms => new Promise(r => setTimeout(r, ms));
const row = (session, more = {}) => ({session, title: `Title ${session}`, updatedAt: Date.now() - 5 * 60_000, turn: null, lease: null, cwd: null, ...more});

const CONFIG = {account: 'self', mcp: [], pappai: true, imagegen: true, defaults: {strict: false, skills: [], project: {instructions: true, skills: true}}, limits: {maxSessionSize: '200MB', maxActiveTurns: 4, unboundDays: 30}};
const stateOf = (config = {}, more = {}) => ({account: {mode: 'self', state: 'ok', label: 'me@example.org', plan: 'plus'}, mcp: [], provider: {name: 'codex', version: '1'}, config: {...CONFIG, ...config}, version: 1, signIn: null, ...more});

async function world(t, {lent = {}, sessions = [], leases = [], folder = async ({cwd}) => ({cwd: cwd ?? '/home/ann'}), open = async () => ({}), run = async () => {}, size, state, answers = {}} = {}) {
  const s = await testScreen(size);
  t.after(() => s.close());
  const w = {...s, sessions, log: [], exits: 0, state: {...stateOf(), lent, ...state}};
  const api = {
    list: async x => { w.log.push(['list', x]); if (w.broken) throw new MethodError('account_unavailable', 'The account is away'); const found = w.sessions.filter(r => !x.search || r.title.includes(x.search)); return x.cursor ? {sessions: found.slice(2)} : {sessions: found.slice(0, w.page ?? 99), ...(w.page && found.length > w.page ? {cursor: 'C'} : {})}; },
    leases: async () => leases,
    folder: async x => { w.log.push(['folder', x]); return folder(x); },
    remove: async x => { w.log.push(['remove', x]); w.sessions = w.sessions.filter(r => r.session !== x.session); },
    state: async () => { if (w.stateFails) throw new Error('away'); return structuredClone(w.state); },
    ...Object.fromEntries(['save', 'interrupt', 'signIn', 'cancelSignIn', 'signOut', 'addLogin', 'selectLogin', 'dropLogin', 'setLogin', 'keyModels', 'accounts', 'use', 'share', 'unshare', 'shares', 'models', 'nodes', 'folders', 'tools', 'sources', 'sourceSessions', 'sourceSession', 'importSession'].map(op => [op, async x => { w.log.push([op, x]); return answers[op]?.(x, w) ?? (['accounts', 'shares', 'models', 'keyModels', 'nodes', 'folders', 'tools', 'sources'].includes(op) ? [] : {}); }])),
    open: async x => { w.log.push(['open', x]); return {command: 'prog', args: [], warnings: [], close: async () => { w.log.push(['close']); }, ...await open(x, w)}; },
  };
  w.shell = openForm(s.renderer, {form: {title: 'Codex', self: 'ME', lent}, api, searchMs: 10, waitMs: 10, pollMs: 10, run: async x => { w.log.push(['run']); await run(x, w); }, onExit: () => { w.exits++; }});
  w.of = name => w.log.filter(([n]) => n === name).map(([, x]) => x);
  w.see = async what => { for (let i = 0; i < 100; i++) { const f = (await s.frame()).replace(/[\s│┃]+/g, ' '); if (typeof what === 'string' ? f.includes(what) : what.test(f)) return f; await sleep(10); } assert.fail(`${what} did not appear:\n${await s.frame()}`); };
  w.until = async fn => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(10); } assert.fail('timeout'); };
  w.focus = async key => { assert.ok(w.shell.ui.focusKey(key), `no control ${key}\n${await s.frame()}`); };
  w.press = async key => { await w.focus(key); await s.key('enter'); };
  w.has = key => w.shell.ui.ring.some(e => e.key === key);
  w.fill = async (key, text) => { await w.focus(key); await s.key('u', {ctrl: true}); await s.key('k', {ctrl: true}); await s.type(text); };
  await w.see(/Sessions/);
  return w;
}

test('without sessions the form offers a new one, with the folder filled in', async t => {
  const w = await world(t);
  await w.see('There are no sessions yet');
  await w.key('enter');
  const f = await w.see('/home/ann');
  assert.match(f, /works with your permissions while this window is open/);
  assert.ok(!w.has('lease') && !f.includes('Save'));
  await w.fill('instructions', 'Be brief');
  w.sessions = [row('N')];
  await w.press('start');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{instructions: 'Be brief', cwd: '/home/ann'}]);
  // Back in the list, on the session that was made.
  await w.see('Title N');
  assert.equal(w.shell.page, 'sessions');
  assert.equal(w.shell.ui.focused().key, 'open:N');
  assert.deepEqual(w.log.map(([n]) => n).filter(n => n !== 'folder'), ['list', 'open', 'run', 'close', 'list']);
});

test('a session without a lease of its own opens with what the call lends, in the folder that it had', async t => {
  const w = await world(t, {sessions: [row('A', {cwd: '/old'})]});
  assert.match(await w.see('Title A'), /5 min ago · no lease of its own · \/old/);
  await w.key('enter');
  await w.until(() => w.shell.ui.focused().key === 'open:A');
  assert.deepEqual(w.of('folder').at(-1), {cwd: '/old'});
  await w.press('open:A');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{session: 'A', cwd: '/old'}]);
});

test('without a lent lease such a session does not open and says why', async t => {
  for (const [lent, reason] of [[null, /start this method with\s+your permissions/], [{problem: 'It does not let the agent run programs'}, /It does not let the agent run\s+programs/]]) {
    const w = await world(t, {lent, sessions: [row('A')]});
    await w.see('Title A');
    await w.press('session:A');
    await w.see(reason);
    assert.deepEqual([w.has('open:A'), w.has('folder:A'), w.has('delete:A')], [false, false, true]);
    assert.equal(w.shell.ui.focused().key, 'session:A');
    if (lent) { await w.press('nav:new'); await w.see(reason); assert.ok(!w.has('start')); }
  }
});

test('a session with a lease says whose it is and has no folder to choose', async t => {
  const w = await world(t, {lent: null, sessions: [row('A', {lease: LEASE, turn: {id: 'T', state: 'working'}})]});
  assert.match(await w.see('Title A'), /working/);
  await w.press('session:A');
  await w.see(/lease “work” of Ann, not with your\s+permissions/);
  assert.ok(!w.has('folder:A'));
  await w.press('open:A');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{session: 'A'}]);
});

test('a new session on a lease: the binding is announced, and the folder follows the lease until it is typed', async t => {
  const leases = [{id: 'L1', name: 'one'}, {id: 'L2', name: 'two'}, {id: 'L3', name: 'three', problem: 'It is suspended'}];
  const w = await world(t, {lent: null, leases, folder: async ({lease}) => ({cwd: `/home/${lease}`})});
  await w.press('nav:new');
  assert.match(await w.see('Choose a lease'), /keeps this lease for good/);
  assert.ok(!w.has('start'));
  const pick = async name => { await w.press('lease'); await w.click(`${name}`); };
  await pick('one'); await w.see('/home/L1');
  await pick('two'); await w.see('/home/L2');
  await pick('three'); await w.see(/does not fit. It is suspended/);
  assert.ok(!w.has('start'));
  await pick('one'); await w.see('/home/L1');
  await w.fill('folder:new', '/typed');
  await pick('two');
  await w.see('/typed');
  await w.press('start');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{lease: 'L2', cwd: '/typed'}]);
});

test('the leases that come late get the focus', async t => {
  const gate = Promise.withResolvers(), leases = [];
  const w = await world(t, {lent: null, leases: gate.promise.then(() => leases)});
  await w.see('There are no sessions yet');
  await w.key('enter');
  await w.see('Reading the leases');
  leases.push({id: 'L1', name: 'one'}); gate.resolve();
  await w.see('one');
  assert.equal(w.shell.ui.focused().key, 'lease');
});

test('without leases the form says what to do', async t => {
  const w = await world(t, {lent: null});
  await w.press('nav:new');
  await w.see('You have given this APP no lease');
  assert.ok(!w.has('start'));
});

test('a folder that does not open is an error of its field, and nothing typed is lost', async t => {
  const w = await world(t, {open: async ({cwd}) => { if (cwd === '/bad') throw new MethodError('invalid_input', 'The lease does not open this folder', {path: '/cwd'}); return {}; }});
  await w.press('nav:new'); await w.see('/home/ann');
  await w.fill('folder:new', '/bad'); await w.fill('instructions', 'KEEP');
  await w.press('start');
  const f = await w.see('does not open this folder');
  assert.match(f, /\/bad/); assert.match(f, /KEEP/);
  assert.deepEqual([w.of('run').length, w.shell.ui.focused().key], [0, 'folder:new']);
  await w.fill('folder:new', '/good');
  await w.press('start');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open').at(-1), {instructions: 'KEEP', cwd: '/good'});
});

test('a list that cannot be read after the program is shown with its error', async t => {
  const w = await world(t, {run: async (_, w) => { w.broken = true; }});
  await w.press('nav:new'); await w.see('/home/ann');
  await w.press('start');
  await w.see('The account is away');
  assert.equal(w.shell.page, 'sessions');
});

test('one press opens one window, and its warnings are read before it', async t => {
  const gate = Promise.withResolvers(), w = await world(t, {sessions: [row('A', {lease: LEASE})], open: async () => { await gate.promise; return {warnings: ['The MCP connection X is not available']}; }});
  await w.see('Title A');
  await w.press('session:A');
  await w.press('open:A'); await w.press('open:A');
  gate.resolve();
  await w.see('X is not available');
  assert.deepEqual([w.of('open').length, w.of('run').length], [1, 0]);
  await w.key('enter');
  await w.until(() => w.of('close').length);
  assert.equal(w.of('run').length, 1);
});

test('a session is deleted only after a question', async t => {
  const w = await world(t, {sessions: [row('A'), row('B')]});
  await w.see('Title A');
  await w.press('session:A');
  await w.press('delete:A');
  await w.see('It cannot be brought');
  await w.key('enter');
  assert.deepEqual(w.of('remove'), []);
  await w.press('delete:A');
  await w.see('It cannot be brought');
  await w.key('right'); await w.key('enter');
  await w.until(() => w.of('remove').length);
  await w.see('Deleted.');
  assert.ok(!(await w.frame()).includes('Title A'));
});

test('the list shows changes after the program, finds, goes on and says when it cannot be read', async t => {
  const w = await world(t, {sessions: [row('A'), row('B'), row('C', {title: 'evil\x1b[31m\ntitle'})], run: async (_, w) => { w.sessions[0].title = 'Renamed'; }});
  assert.match(await w.see('Title A'), /evil \[31m title/);
  await w.press('session:A'); await w.press('open:A');
  await w.see('Renamed');
  await w.focus('search'); await w.type('B');
  await w.until(() => w.of('list').at(-1).search === 'B');
  assert.ok(!(await w.see('Title B')).includes('Renamed'));
  assert.equal(w.shell.ui.focused().key, 'search');
  w.page = 2;
  await w.key('backspace');
  await w.see('More');
  await w.press('more');
  await w.see('evil');
  w.broken = true;
  await w.focus('search'); await w.type('x');
  await w.see('The account is away');
  w.broken = false;
  await w.fill('search', '');
  await w.see('Renamed');
});

test('a small window has the same controls, and Ctrl+C leaves', async t => {
  const w = await world(t, {sessions: [row('A', {lease: LEASE})], size: {width: 60, height: 20}});
  await w.see('Title A');
  await w.press('session:A');
  await w.see('Open');
  await w.press('nav:new'); await w.see('/home/ann');
  await w.type('x');
  await w.key('c', {ctrl: true});
  assert.equal(w.exits, 1);
});

const go = async (w, page) => { w.shell.go(page); return w.frame(); };
const NODES = [{id: 'T', parentId: '~', type: 'team', name: 'Tools'}, {id: 'GH', parentId: 'T', type: 'app', name: 'github'}, {id: 'P', parentId: 'T', type: 'app', name: 'helper'}, {id: 'ME', parentId: 'T', type: 'app', name: 'codex'}];
const OUT = {account: {mode: 'self', state: 'login_required'}};

test('without a sign-in the form opens on Account, and the page notices the end of the sign-in', async t => {
  const w = await world(t, {state: stateOf({}, {account: {mode: null, state: 'unconfigured'}, config: {...CONFIG, account: undefined, limits: undefined}}), sessions: [row('A')], answers: {
    signIn: (_, w) => { w.state.signIn = {url: 'https://example.org/device', userCode: 'AB-12', expiresAt: new Date(Date.now() + 9e5).toISOString()}; return w.state.signIn; }}});
  const f = await w.see('Codex needs an account');
  assert.equal(w.shell.page, 'account');
  assert.ok(!w.has('share') && !w.has('signOut') && !w.has('nav:limits') && w.has('accounts'), f);
  await w.press('signIn');
  await w.see('AB-12'); await w.see('https://example.org/device'); await w.see('about 15 min');
  assert.ok(!w.has('signIn') && w.has('signIn:cancel'));
  Object.assign(w.state, stateOf());
  await w.see('Signed in: me@example.org · plus');
  await w.see('Signed in.');
  await w.until(() => w.has('share') && w.has('nav:limits'));
  assert.equal(w.of('list').length, 2, 'the sessions are read again');
});

test('sessions say why they do not open without a sign-in', async t => {
  const w = await world(t, {state: OUT, sessions: [row('A')]});
  await w.see('Not signed in');
  await go(w, 'sessions');
  await w.see('Sign in on the page Account'); await w.see('Title A');
  await w.press('session:A');
  assert.deepEqual([w.has('open:A'), w.has('delete:A')], [false, true]);
  await go(w, 'new');
  assert.ok(!w.has('start') && w.has('toAccount'));
});

test('a sign-in that failed or is cancelled can be repeated', async t => {
  const w = await world(t, {state: {...OUT, signIn: {error: 'The sign-in failed or ran out of time'}}, answers: {
    signIn: (_, w) => { w.state.signIn = {url: 'u', userCode: 'AB'}; return w.state.signIn; }, cancelSignIn: (_, w) => { w.state.signIn = null; return {}; }}});
  await w.see('ran out of time');
  assert.ok(w.has('signIn:dismiss'));
  await w.press('signIn');
  await w.see('AB');
  await w.press('signIn:cancel');
  await w.until(() => w.has('signIn'));
});

test('an account is shared with an APP of the tree', async t => {
  const shared = [];
  const w = await world(t, {answers: {nodes: () => NODES, shares: () => shared, share: ({node}) => { if (!shared.denied) { shared.denied = true; throw new MethodError('permission_denied', 'This APP needs {"node":"P","lease":true}'); } shared.push({lease: 'N', to: [{id: node, name: 'helper'}]}); return {lease: 'N'}; }, unshare: () => { shared.length = 0; return {}; }}});
  await go(w, 'account');
  const choose = async () => { await w.press('share'); await w.see('Share the account with'); await w.type('helper'); await w.key('enter'); };
  await choose();
  await w.see('{"node":"P","lease":true}');
  await choose();
  await w.see('◆ helper'); await w.see('choose this account on its page Account');
  assert.deepEqual(w.of('share'), [{node: 'P'}, {node: 'P'}]);
  await w.press('unshare:N');
  await w.see('All sessions of that APP are deleted');
  await w.key('right'); await w.key('enter');
  await w.until(() => w.of('unshare').length && !w.has('unshare:N'));
});

test('a profile chooses an account from those that are shared with it', async t => {
  const w = await world(t, {state: stateOf({}, {account: {mode: null, state: 'unconfigured'}}), answers: {
    accounts: () => [{lease: 'P1', main: {id: 'MAIN', name: 'main codex'}, state: 'ok', label: 'me', plan: 'plus'}],
    use: ({lease}, w) => { Object.assign(w.state, stateOf({account: {lease}, limits: undefined}, {account: {mode: 'lease', lease, state: 'ok', label: 'me'}, version: 2})); return {version: 2}; }}});
  await w.see('needs an account');
  await w.press('accounts');
  await w.see('main codex');
  await w.press('use:P1');
  await w.see('Signed in with the account of another APP: me'); await w.see('in use');
  assert.deepEqual([w.of('use'), w.has('share'), w.has('nav:limits'), w.has('signOut')], [[{lease: 'P1'}], false, false, false]);
});

test('a connection is added from the tree, its tools are chosen, and Save stores the whole configuration once', async t => {
  const w = await world(t, {answers: {nodes: () => NODES, tools: () => [{name: 'read', readOnly: true}, {name: 'write', readOnly: false, description: 'Writes'}], save: ({config}, w) => { Object.assign(w.state, {config: {...CONFIG, ...config}, version: 2, mcp: [{node: 'GH', state: 'permission_denied', hint: 'needs {"node":"GH","methods":"mcp.use"}'}]}); return {version: 2, warnings: [{field: '/mcp/0', code: 'permission_denied', hint: ''}]}; }}});
  await go(w, 'connections');
  await w.press('mcp:add');
  await w.see('Choose an MCP APP');
  await w.type('github'); await w.key('enter');
  await w.until(() => w.has('tools:GH'));
  await w.press('tools:GH'); await w.key('down'); await w.key('down'); await w.key('enter');
  await w.until(() => w.has('tool:GH:write'));
  await w.press('tool:GH:read');
  await w.key('s', {ctrl: true});
  await w.see('lacks permissions for a connection'); await w.see('needs {"node":"GH","methods":"mcp.use"}');
  const [{config, baseVersion}] = w.of('save');
  assert.deepEqual([w.of('save').length, baseVersion, config.mcp], [1, 1, [{node: 'GH', tools: {allow: ['read']}}]]);
  assert.deepEqual({...config, mcp: []}, CONFIG);
  assert.equal(w.of('tools').length, 1);
  await w.press('remove:GH');
  assert.ok(!w.has('mcp:GH'));
});

test('tools that cannot be read are written by hand, and rules of the configuration stay', async t => {
  const w = await world(t, {state: stateOf({mcp: [{node: 'A', tools: {allow: ['x']}}, {node: 'B', tools: {allow: ['get_*'], deny: ['get_all']}}]}), answers: {tools: () => { throw new MethodError('permission_denied', 'No right'); }}});
  await go(w, 'connections');
  await w.press('mcp:A');
  await w.see('No right');
  await w.fill('names:A', 'y');
  // Without a redraw in between.
  await w.fill('mcp:id', 'C'); await w.press('mcp:addId');
  await w.press('mcp:B');
  await w.see('Rules from the configuration');
  await w.key('s', {ctrl: true});
  await w.until(() => w.of('save').length);
  assert.deepEqual(w.of('save')[0].config.mcp, [{node: 'A', tools: {allow: ['y']}}, {node: 'B', tools: {allow: ['get_*'], deny: ['get_all']}}, {node: 'C'}]);
});

test('settings offer the models and efforts of the account, and a wrong value is shown at its field', async t => {
  const w = await world(t, {answers: {models: () => [{id: 'm1', name: 'One', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true}, {id: 'm2', name: 'Two', efforts: ['max'], defaultEffort: 'max'}],
    folders: ({path}) => path === '/' ? [{path: '/w', name: 'w'}] : [], save: ({config}) => { if (config.limits.maxActiveTurns === 'many') throw new MethodError('invalid_config', '/limits/maxActiveTurns: expected a whole number above 0', {path: '/limits/maxActiveTurns'}); return {version: 2, warnings: []}; }}});
  await go(w, 'settings');
  await w.see('Default (One)');
  await w.press('set:model'); await w.key('down'); await w.key('down'); await w.key('enter');
  await w.see('Default (max)');
  await w.press('set:effort'); await w.key('down'); await w.key('enter');
  await w.press('set:cwd:browse'); await w.see('Choose a folder'); await w.key('down'); await w.key('enter');
  await w.focus('set:pappai'); await w.key('space');
  await go(w, 'limits');
  await w.fill('limit:maxActiveTurns', 'many');
  await go(w, 'settings');
  await w.key('s', {ctrl: true});
  await w.until(() => w.shell.page === 'limits');
  await w.see('expected a whole number above 0');
  assert.equal(w.shell.ui.focused().key, 'limit:maxActiveTurns');
  await w.fill('limit:maxActiveTurns', '');
  await w.key('s', {ctrl: true});
  await w.see('Saved.');
  const {config} = w.of('save').at(-1);
  assert.deepEqual([config.defaults.model, config.defaults.effort, config.defaults.cwd, config.pappai, config.limits], ['m2', 'max', '/w', false, {maxSessionSize: '200MB', unboundDays: 30}]);
});

test('the tree of folders opens on the way to a folder, also to one that is not there', async () => {
  const tree = {'/': ['a', 'z'], '/a': ['b'], '/a/b': ['c']};
  const read = async path => { if (!tree[path]) throw new Error('no'); return tree[path].map(name => ({name, path: `${path === '/' ? '' : path}/${name}`})); };
  for (const [value, at] of [['/a/b/c', '/a/b/c'], ['/a/b/gone', '/a/b'], ['/gone/x', '/'], ['', '/'], ['/z', '/z']]) assert.equal((await folderTree(read, value)).value, at, value);
  await assert.rejects(folderTree(async () => { throw new Error('nothing'); }, '/a'), /nothing/);
});

test('limits that were set before the first sign-in stay, those of a profile go', () => {
  const limits = {unboundDays: 365}, before = {account: undefined, mcp: [], limits};
  assert.deepEqual(toConfig(before, new Draft(before).fields).limits, limits);
  const d = new Draft(CONFIG);
  d.fields.maxActiveTurns = '9';
  assert.equal(d.rebase({...CONFIG, account: {lease: 'L'}, limits: undefined}), false);
  assert.deepEqual([d.dirty, toConfig({account: {lease: 'L'}}, d.fields).limits], [false, undefined]);
});

test('the end of a sign-in is noticed after a request that failed', async t => {
  const w = await world(t, {state: {...OUT, signIn: {url: 'u', userCode: 'AB-12'}}});
  await w.see('AB-12');
  w.stateFails = true; await sleep(50); w.stateFails = false;
  Object.assign(w.state, stateOf());
  await w.see('Signed in: me@example.org');
});

test('what comes late does not close a tree', async t => {
  const gate = Promise.withResolvers(), w = await world(t, {folder: () => gate.promise, answers: {nodes: () => NODES}});
  await go(w, 'connections');
  await w.press('mcp:add');
  await w.see('Choose an MCP APP');
  gate.resolve({cwd: '/w'});
  await sleep(150);
  assert.match(await w.frame(), /Choose an MCP APP/);
});

test('an account that lists no models takes their names as text', async t => {
  const w = await world(t, {answers: {models: () => { throw new MethodError('unknown_method', 'no'); }}});
  await go(w, 'settings');
  await w.fill('set:model', 'gpt-x');
  await w.key('s', {ctrl: true});
  await w.until(() => w.of('save').length);
  assert.equal(w.of('save')[0].config.defaults.model, 'gpt-x');
});

test('a change of somebody else is taken in, and what the user typed is kept', async t => {
  let saves = 0;
  const w = await world(t, {answers: {save: (_, w) => { if (saves++) return {version: 3, warnings: []}; Object.assign(w.state, {version: 2, config: {...CONFIG, pappai: false, defaults: {...CONFIG.defaults, cwd: '/theirs'}}}); throw new MethodError('version_conflict', 'at 2'); }}});
  await go(w, 'settings');
  await w.fill('set:instructions', 'Mine');
  await w.key('s', {ctrl: true});
  await w.see('have changed meanwhile');
  await w.key('s', {ctrl: true});
  await w.until(() => w.of('save').length === 2);
  const {config, baseVersion} = w.of('save')[1];
  assert.deepEqual([baseVersion, config.pappai, config.defaults.cwd, config.defaults.instructions], [2, false, '/theirs', 'Mine']);
});

test('the pages fit a narrow window', async t => {
  const w = await world(t, {size: {width: 60, height: 20}, state: stateOf({mcp: [{node: 'GH'}]}, {mcp: [{node: 'GH', state: 'permission_denied', hint: 'needs a rule'}]}), answers: {nodes: () => NODES}});
  for (const [page, text] of [['account', 'Signed in'], ['connections', 'github'], ['settings', 'Model'], ['limits', 'Largest session']]) { await go(w, page); await w.see(text); }
});

test('a session with a running turn opens after it, or after an interruption', async t => {
  for (const how of ['wait', 'interrupt', 'give up']) {
    let turn = true;
    const w = await world(t, {sessions: [row('A')], open: () => { if (turn) throw new MethodError('agent.busy', 'A turn is running', {turn: 'T'}); }, answers: {interrupt: () => { turn = false; }}});
    await w.see('Title A'); await w.key('enter');
    await w.until(() => w.shell.ui.focused().key === 'open:A');
    await w.press('open:A');
    await w.see('The agent is working in this session');
    await w.key('tab'); if (how === 'interrupt') await w.key('tab');
    await w.key('enter');
    if (how === 'interrupt') { await w.until(() => w.of('run').length); assert.deepEqual(w.of('interrupt'), [{session: 'A'}]); continue; }
    await w.see('Waiting for the end of the turn');
    if (how === 'give up') { await w.key('escape'); const n = w.of('open').length; await sleep(60); assert.ok(w.of('open').length <= n + 1); assert.equal(w.of('run').length, 0); continue; }
    turn = false;
    await w.until(() => w.of('close').length);
    assert.equal(w.of('run').length, 1);
    assert.ok(!(await w.see('Title A')).includes('Waiting'));
  }
});

const LOGINS = {accounts: [{account: 'main', label: 'me@example.org', plan: 'plus', state: 'ok', selected: true}, {account: 'a1', label: 'work@example.org', plan: 'pro', state: 'ok'}, {account: 'a2', label: 'old@example.org', state: 'expired'}]};
test('another account of the APP is chosen, and a switch that waits is shown', async t => {
  const w = await world(t, {state: {logins: structuredClone(LOGINS)}, size: {width: 90, height: 60}, answers: {
    selectLogin: ({account, interrupt}, w) => {
      if (account === 'main') { delete w.state.logins.switching; return {state: 'ok'}; }
      if (!interrupt) { w.state.logins.switching = {account, turns: 2}; return {state: 'waiting', turns: 2}; }
      delete w.state.logins.switching;
      for (const a of w.state.logins.accounts) if (a.account === account) a.selected = true; else delete a.selected;
      return {state: 'ok'};
    }}});
  await go(w, 'account');
  await w.see('me@example.org · plus — in use'); await w.see('old@example.org — the sign-in has expired');
  assert.deepEqual([w.has('select:main'), w.has('select:a1'), w.has('select:a2'), w.has('again:a2'), w.has('signOut')], [false, true, false, true, false]);
  await w.press('select:a1');
  await w.see('Switching to work@example.org · pro: 2 running turns have to end first');
  assert.ok(!w.has('select:a1'));
  await w.press('switch:cancel');
  await w.until(() => w.has('select:a1'));
  await w.press('select:a1'); await w.until(() => w.has('switch:now'));
  await w.press('switch:now'); await w.see('Interrupt the 2 running turns');
  await w.key('tab'); await w.key('enter');
  await w.see('work@example.org · pro — in use');
  assert.deepEqual(w.of('selectLogin').at(-1), {account: 'a1', interrupt: true});
});

test('an account is added beside the one in use, and signed out alone', async t => {
  const w = await world(t, {state: {logins: structuredClone(LOGINS)}, size: {width: 90, height: 60}, answers: {
    addLogin: (_, w) => { w.state.signIn = {url: 'https://example.org/device', userCode: 'CD-34'}; return {account: 'a3', ...w.state.signIn}; },
    cancelSignIn: (_, w) => { w.state.signIn = null; return {}; }, dropLogin: ({account}, w) => { w.state.logins.accounts = w.state.logins.accounts.filter(a => a.account !== account); return {}; }}});
  await go(w, 'account');
  await w.press('login:add'); await w.see('CD-34');
  await w.press('signIn:cancel'); await w.until(() => w.has('login:add'));
  assert.ok(!(await w.frame()).includes('Signed in.'));
  await w.press('logout:a1'); await w.see('Sign out of work@example.org · pro?');
  await w.key('tab'); await w.key('enter');
  await w.until(() => !w.has('logout:a1'));
  assert.deepEqual(w.of('dropLogin'), [{account: 'a1'}]);
});

test('a new account signs in with the program of the provider', async t => {
  const w = await world(t, {state: {logins: {accounts: [LOGINS.accounts[0]]}}, answers: {addLogin: () => ({account: 'a1', window: true})}, run: (_, w) => { w.state.logins.accounts.push(LOGINS.accounts[1]); }});
  await go(w, 'account');
  await w.press('login:add');
  await w.see('work@example.org');
  assert.deepEqual(w.of('open'), [{signIn: true, login: 'a1'}]);
  await w.see('Signed in.');
});

test('a program of its own signs in where the provider has one', async t => {
  const w = await world(t, {state: {account: {mode: null, state: 'unconfigured'}}, answers: {signIn: () => ({window: true})}, run: (_, w) => { w.state.account = {mode: 'self', state: 'ok'}; }});
  await w.press('signIn');
  await w.until(() => w.of('close').length);
  assert.deepEqual(w.of('open'), [{signIn: true}]);
  await w.see('Signed in.');
  w.state.account = {mode: 'self', state: 'login_required'};
});

// ---- Keys and another provider

const BIG = {width: 90, height: 70}, KEY = 'abc.DEF-0001', OWN = {baseUrl: 'https://api.example.com/v1', name: 'api.example.com'};
const offered = [{id: 'fast', name: 'Fast', efforts: ['low', 'high'], defaultEffort: 'high'}, {id: 'plain', name: 'plain', efforts: []}, ...Array.from({length: 500}, (_, i) => ({id: `v/model-${i}`, name: `Model ${i}`, efforts: []}))];
const KEYED = {keys: true, config: {...CONFIG, provider: OWN}, account: {mode: 'self', state: 'ok', service: OWN.name},
  logins: {accounts: [{account: 'main', label: 'one', key: '…0001', state: 'ok', selected: true, model: 'fast', effort: 'low'}, {account: 'a1', label: 'two', key: '…0002', state: 'expired', model: 'plain'}]}};

test('an APP without an account takes another provider: address, key, model', async t => {
  const {account: _, ...config} = CONFIG;
  const w = await world(t, {size: BIG, state: {keys: true, config, account: {mode: null, state: 'unconfigured'}}, answers: {
    keyModels: ({key}) => { if (key === 'bad') throw new MethodError('invalid_key', 'x does not accept this key'); return offered; },
    save: ({config}, w) => { w.state.config = config; w.state.version++; return {warnings: []}; },
    addLogin: (x, w) => { Object.assign(w.state, structuredClone(KEYED)); return {account: 'main', selected: true, state: 'ok'}; }}});
  await go(w, 'account');
  await w.press('provider'); await w.see(/what the agent reads goes to this provider/i);
  await w.fill('key:address', OWN.baseUrl); await w.fill('key:value', 'bad');
  assert.ok(!(await w.frame()).includes('bad'));
  await w.press('key:next'); await w.see('does not accept this key');
  await w.fill('key:value', KEY); await w.press('key:next');
  await w.see('Model 3'); await w.see(/490 more/);
  assert.deepEqual([w.of('save'), w.of('addLogin')], [[], []]);
  await w.fill('key:find', 'model-499'); await w.see('Model 499');
  await w.fill('key:find', 'fast'); await w.until(() => !w.has('key:model:v/model-499'));
  await w.press('key:model:fast');
  await w.press('key:done');
  await w.see('one …0001');
  const [{config: saved}] = w.of('save');
  assert.deepEqual([saved.provider, saved.mcp, w.of('addLogin')], [{baseUrl: OWN.baseUrl}, [], [{key: KEY, model: 'fast'}]]);
  assert.deepEqual(w.of('keyModels').at(-1), {key: KEY, provider: {baseUrl: OWN.baseUrl}});
  assert.ok(!(await w.frame()).includes(KEY));
});

test('leaving the form of a key stores nothing', async t => {
  const w = await world(t, {size: BIG, state: KEYED, answers: {keyModels: () => offered}});
  await go(w, 'account');
  await w.press('key:add'); await w.fill('key:value', KEY); await w.press('key:next'); await w.see('Model 3');
  await w.press('key:cancel');
  await w.until(() => w.has('key:add'));
  assert.deepEqual([w.of('save'), w.of('addLogin'), w.has('login:add')], [[], [], false]);
  // Nor is it there the next time.
  await w.press('key:add'); await w.press('key:next');
  await w.see('Type or paste the key');
});

test('the accounts with keys show their model, which is changed at once, and a refused key is replaced', async t => {
  const w = await world(t, {size: BIG, state: structuredClone(KEYED), answers: {models: () => offered, setLogin: ({account, model, effort}, w) => { Object.assign(w.state.logins.accounts.find(a => a.account === account), {model, effort: effort ?? undefined}); return {}; }}});
  await go(w, 'account');
  await w.see('at api.example.com'); await w.see('one …0001 — in use'); await w.see('Model: fast · effort low'); await w.see('the key is not accepted any more');
  await w.press('model:main'); await w.fill('key:find', 'plain'); await w.press('key:model:plain'); await w.press('key:done');
  await w.see('Model: plain');
  assert.deepEqual(w.of('setLogin'), [{account: 'main', model: 'plain', effort: null}]);
  await w.press('replace:a1'); await w.fill('key:value', KEY); await w.press('key:next');
  await w.until(() => w.of('addLogin').length);
  assert.deepEqual(w.of('addLogin'), [{account: 'a1', key: KEY}]);
});

test('a key of OpenAI is added beside a sign-in, without a model', async t => {
  const w = await world(t, {size: BIG, state: {keys: true, logins: structuredClone(LOGINS)}});
  await go(w, 'account');
  assert.ok(w.has('login:add') && !w.has('provider'));
  await w.press('key:add'); await w.fill('key:value', KEY); await w.fill('key:label', 'api'); await w.press('key:next');
  await w.until(() => w.of('addLogin').length);
  assert.deepEqual([w.of('addLogin'), w.of('keyModels')], [[{key: KEY, label: 'api'}], []]);
});

test('an APP that knows no keys offers none, and images are offered only where there are some', async t => {
  const w = await world(t, {size: BIG, state: {logins: structuredClone(LOGINS)}});
  await go(w, 'account');
  assert.deepEqual([w.has('key:add'), w.has('model:main')], [false, false]);
  await go(w, 'settings'); await w.until(() => w.has('set:imagegen'));
  const other = await world(t, {size: BIG, state: structuredClone(KEYED), answers: {models: () => offered}});
  await go(other, 'settings'); await other.until(() => other.has('set:pappai'));
  assert.ok(!other.has('set:imagegen'));
  // So many models are not a list to scroll through.
  await other.until(() => other.has('set:model')); await other.fill('set:model', 'v/model-7'); await other.key('s', {ctrl: true});
  await other.until(() => other.of('save').length);
  assert.deepEqual([other.of('save')[0].config.defaults.model, other.of('save')[0].config.provider], ['v/model-7', OWN]);
});

const EMPTY = () => { const {account: _, ...config} = CONFIG; return {keys: true, config, account: {mode: null, state: 'unconfigured'}}; };
test('a key that is not kept in the end leaves the APP without the provider', async t => {
  const w = await world(t, {size: BIG, state: EMPTY(), answers: {keyModels: () => offered, save: ({config}, w) => { w.state.config = config; w.state.version++; return {version: w.state.version, warnings: []}; },
    addLogin: () => { throw new MethodError('provider_unreachable', 'gone away'); }}});
  await go(w, 'account');
  await w.press('provider'); await w.fill('key:address', OWN.baseUrl); await w.fill('key:value', KEY); await w.press('key:next');
  await w.press('key:model:plain'); await w.press('key:done'); await w.see('gone away');
  assert.deepEqual(w.of('save').map(x => x.config.provider), [{baseUrl: OWN.baseUrl}, undefined]);
});
test('an APP without keys goes back to OpenAI', async t => {
  const w = await world(t, {size: BIG, state: {keys: true, config: {...CONFIG, provider: OWN}, account: {mode: 'self', state: 'login_required', service: OWN.name}, logins: {accounts: []}},
    answers: {save: ({config}, w) => { w.state.config = config; w.state.account = {mode: 'self', state: 'login_required'}; w.state.version++; return {warnings: []}; }}});
  await go(w, 'account');
  await w.press('openai'); await w.until(() => w.has('signIn'));
  assert.ok(!('provider' in w.of('save')[0].config) && !w.has('openai'));
});
test('the same address written otherwise keeps the provider as it is, and a short key can be replaced', async t => {
  const w = await world(t, {size: BIG, state: {keys: true, config: {...CONFIG, provider: {...OWN, models: [{id: 'own'}]}}, account: {mode: 'self', state: 'login_required', service: OWN.name}, logins: {accounts: []}}, answers: {keyModels: () => offered}});
  await go(w, 'account');
  await w.press('provider'); await w.fill('key:address', `${OWN.baseUrl}/`); await w.fill('key:value', KEY); await w.press('key:next'); await w.press('key:model:plain'); await w.press('key:done');
  await w.until(() => w.of('addLogin').length);
  assert.deepEqual(w.of('save'), []);
  const short = await world(t, {size: BIG, state: {...structuredClone(KEYED), logins: {accounts: [...KEYED.logins.accounts, {account: 'a2', label: 'key', state: 'expired', model: 'plain'}]}}});
  await go(short, 'account'); await short.until(() => short.has('replace:a1'));
  assert.deepEqual([short.has('replace:a2'), short.has('again:a2')], [true, false]);
});

test('a profile leaves the account of the other APP and starts from nothing', async t => {
  const w = await world(t, {size: BIG, state: {keys: true, config: {...CONFIG, account: {lease: 'L'}, limits: undefined}, account: {mode: 'lease', lease: 'L', state: 'ok', label: 'me@example.org'}}, answers: {
    save: ({config}, w) => { w.state.config = config; w.state.account = {mode: null, state: 'unconfigured'}; w.state.version++; return {warnings: []}; }}});
  await go(w, 'account');
  await w.until(() => w.has('disconnect'));
  assert.deepEqual(['signIn', 'key:add', 'provider'].map(w.has), [false, false, false]);
  await w.press('disconnect'); await w.see(/sessions made so far stay with that APP/);
  await w.key('tab'); await w.key('enter');
  await w.until(() => w.has('provider'));
  assert.deepEqual(['signIn', 'key:add', 'provider', 'disconnect'].map(w.has), [true, true, true, false]);
  const [{config}] = w.of('save');
  assert.deepEqual(['account' in config, config.mcp], [false, CONFIG.mcp]);
});
test('a profile whose main APP is gone can still leave it', async t => {
  const w = await world(t, {size: BIG, state: {config: {...CONFIG, account: {lease: 'L'}, limits: undefined}, account: {mode: 'lease', lease: 'L', state: 'lease_closed'}}});
  await go(w, 'account'); await w.until(() => w.has('disconnect'));
});

// ---- Sessions of other APPs

const SOURCES = [{node: 'A', name: 'Claude home', agent: 'claude'}, {node: 'B', name: 'DeepSeek', agent: 'codex', service: 'api.deepseek.com'}, {node: 'C', name: 'Old', agent: 'codex', problem: 'It has no account yet'}];
const FULL = {format: 'codex/openai', level: 'full', bytes: 2_500_000, messages: 12, actions: 30, loses: ['instructions']}, ONLY = {format: 'history', level: 'history', bytes: 40_000, messages: 12, actions: 28, loses: ['instructions', 'reasoning', 'images']};
const other = {sources: () => SOURCES, sourceSessions: ({search}) => ({sessions: [row('X'), row('Y')].filter(s => !search || s.title.includes(search))}), sourceSession: () => ({tokens: 52_000, window: 200_000, away: false, to: 'OpenAI', levels: [FULL, ONLY]}),
  importSession: (x, w) => { w.sessions = [row('NEW', {title: 'Moved', cwd: x.cwd}), ...w.sessions]; return {session: 'NEW'}; }};
/** The page with a session chosen. */
async function importing(t, answers = {}, options = {}) {
  const w = await world(t, {sessions: [row('OWN')], answers: {...other, ...answers}, ...options});
  await w.see('Title OWN');
  await w.press('import'); await w.see('Choose an APP');
  await w.press('from'); await w.click('Claude home');
  await w.see('Title X');
  await w.press('from:X');
  return w;
}

test('a session of another APP is chosen, described and imported, and stands in the list', async t => {
  const w = await importing(t), f = await w.see('12 messages, 30 actions');
  assert.match(f, /Everything goes over/); assert.match(f, /Stays behind: its instructions\./); assert.match(f, /2\.5 MB/); assert.match(f, /about 52,000 tokens of 200,000/);
  assert.match(f, /The session itself stays where it is/); assert.match(f, /Codex, the default model, at OpenAI/);
  // What is said about it stays in sight, and one Enter too many imports nothing.
  assert.equal(w.shell.ui.focused().key, 'from:X'); assert.ok(!f.includes('another provider'));
  assert.deepEqual([w.of('sourceSessions')[0], w.of('sourceSession')[0]], [{node: 'A'}, {node: 'A', session: 'X'}]);
  await w.until(() => w.has('from:import'));
  await w.fill('from:instructions', 'Be brief');
  await w.press('from:import');
  await w.see('Imported');
  assert.deepEqual(w.of('importSession'), [{node: 'A', session: 'X', format: 'codex/openai', cwd: '/home/ann', instructions: 'Be brief'}]);
  assert.deepEqual([w.shell.page, w.shell.ui.focused().key], ['sessions', 'open:NEW']);
});

test('a person takes only the history when they want, and hears of another provider', async t => {
  const w = await importing(t);
  await w.see('Everything goes over');
  await w.press('from:level'); await w.click('Only the history');
  const f = await w.see('28 actions');
  assert.match(f, /Stays behind: its instructions, the reasoning of the model, images\./);
  await w.press('from:import');
  await w.until(() => w.of('importSession').length);
  assert.equal(w.of('importSession')[0].format, 'history');
  const away = await importing(t, {sourceSession: () => ({away: true, to: 'api.deepseek.com', levels: [ONLY]})});
  assert.match(await away.see('another provider'), /goes to another provider: api\.deepseek\.com/);
  assert.ok(!away.has('from:level'));
});

test('a level that is refused is not lowered without a question', async t => {
  let refused = 0;
  const w = await importing(t, {importSession: (x, w) => { if (x.format !== 'history') { refused++; throw new MethodError('agent.session_too_large', 'The session is too large'); } return other.importSession(x, w); }});
  await w.until(() => w.has('from:import'));
  await w.press('from:import');
  await w.see('Only the history can still go over');
  assert.deepEqual([refused, w.of('importSession').length], [1, 1]);
  await w.key('enter');
  await w.see('The session is too large');
  assert.equal(w.of('importSession').length, 1);
  await w.press('from:import'); await w.see('Only the history can still go over');
  await w.key('right'); await w.key('enter');
  await w.see('Imported');
  assert.equal(w.of('importSession').at(-1).format, 'history');
});

test('a refusal that a lower level does not cure only says why', async t => {
  let answer = new MethodError('agent.busy', 'A turn is running');
  const w = await importing(t, {sourceSession: () => { if (answer) throw answer; return other.sourceSession(); }, importSession: () => { throw new MethodError('invalid_input', 'The lease does not open this folder', {path: '/cwd'}); }});
  await w.see('A turn is running');
  assert.ok(!w.has('from:import'));
  answer = null;
  await w.press('from:retry');
  await w.until(() => w.has('from:import'));
  await w.press('from:import');
  await w.see('does not open this folder');
  assert.equal(w.shell.ui.focused().key, 'folder:import');
});

test('the names of all pages fit 80 columns', async t => {
  const w = await world(t, {size: {width: 80, height: 24}});
  assert.match(await w.see('Import'), /Sessions New session Import Account Connections Settings Limits/);
});

test('sessions of other APPs need the permissions of a person', async t => {
  const w = await world(t, {lent: null, answers: other});
  await w.press('nav:import');
  await w.see('Run with your permissions');
  assert.deepEqual(w.of('sources'), []);
});

test('an APP that gives nothing says why, and one without sessions too', async t => {
  const w = await world(t, {answers: {...other, sourceSessions: () => ({sessions: []})}});
  await w.press('nav:import'); await w.see('Choose an APP');
  await w.press('from'); await w.click('Old');
  await w.see('It has no account yet');
  assert.deepEqual(w.of('sourceSessions'), []);
  await w.press('from'); await w.click('DeepSeek');
  await w.see('It has no sessions');
  const none = await world(t, {answers: {sources: () => []}});
  await none.press('nav:import');
  await none.see('No other agent');
});

test('what comes late of another APP or session changes nothing', async t => {
  const gate = Promise.withResolvers();
  const w = await importing(t, {sourceSession: ({session}) => session === 'X' ? gate.promise : {...other.sourceSession(), levels: [ONLY]}});
  await w.press('from:Y');
  await w.see('28 actions');
  gate.resolve(other.sourceSession());
  await sleep(50);
  assert.ok((await w.see('28 actions')).includes('28 actions') && !(await w.frame()).includes('30 actions'));
});

test('a choice during an import does not change what is imported', async t => {
  const gate = Promise.withResolvers();
  const w = await importing(t, {importSession: async (x, w) => { if (x.format !== 'history') { await gate.promise; throw new MethodError('agent.session_too_large', 'The session is too large'); } return other.importSession(x, w); }});
  await w.until(() => w.has('from:import'));
  await w.press('from:import');
  await w.until(() => w.of('importSession').length);
  await w.press('from:Y'); await w.see('Everything goes over');
  gate.resolve();
  await w.see('Only the history can still go over');
  await w.key('right'); await w.key('enter');
  await w.see('Imported');
  assert.deepEqual(w.of('importSession').map(x => x.session), ['X', 'X']);
});

test('another account of this APP takes back what was said about a session', async t => {
  let to = {away: false, to: 'OpenAI', levels: [FULL]};
  const w = await importing(t, {sourceSession: () => to});
  await w.see('Everything goes over');
  to = {away: true, to: 'api.deepseek.com', levels: [ONLY]};
  w.state = {...w.state, account: {mode: 'self', state: 'login_required'}};
  w.shell.go('account'); await w.press('signOut'); 
  await w.until(() => w.shell.ui.overlay); await w.key('right'); await w.key('enter');
  await w.see('Not signed in');
  w.state = {...w.state, account: {mode: 'self', state: 'ok'}};
  await w.see('Signed in');
  await w.press('nav:import'); await w.see('Title X');
  assert.ok(!w.has('from:import'));
});
