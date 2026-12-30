import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Accounts, Gate, WAIT } from '../src/accounts.mjs';

const tick = (ms = 15) => new Promise(r => setTimeout(r, ms));

test('a closed gate holds new turns, lets those inside end, and opens in order', async () => {
  let turns = 1;
  const gate = new Gate({turns: () => turns}), done = [];
  const go = name => gate.pass(() => gate.enter(async () => { done.push(name); return name; }));
  await go('before');
  gate.close();
  const later = [go('one'), go('two')];
  let idle = false;
  const waits = gate.idle().then(() => { idle = true; });
  await tick();
  assert.deepEqual([done, idle, gate.count], [['before'], false, 1]);
  turns = 0; gate.changed();
  await waits;
  assert.deepEqual(done, ['before']);
  gate.open();
  assert.deepEqual([await Promise.all(later), done], [['one', 'two'], ['before', 'one', 'two']]);
});

test('what is being started counts as a turn', async () => {
  const gate = new Gate(), start = Promise.withResolvers(), entered = gate.enter(() => start.promise);
  gate.close();
  assert.equal(gate.count, 1);
  start.resolve('x');
  assert.equal(await entered, 'x');
  await gate.idle();
  assert.equal(await gate.enter(async () => 'y'), WAIT);
});

test('who waits leaves with the caller, with an interruption and after the time', async () => {
  const gate = new Gate({waitMs: 40}), run = options => gate.pass(() => gate.enter(async () => assert.fail('it ran')), options), abort = new AbortController();
  gate.close();
  const left = assert.rejects(run({signal: abort.signal}), {code: 'agent.turn_failed'}), dropped = assert.rejects(run({key: 'S'}), {code: 'agent.turn_failed'}), late = assert.rejects(run(), {code: 'agent.busy', message: /switched/});
  await tick(5);
  abort.abort(); gate.drop('S');
  await Promise.all([left, dropped, late]);
  gate.open();
});

/** Accounts whose sign-ins are played: status[id] is what the provider says. */
function world(t, {home = mkdtempSync(join(tmpdir(), 'accounts-')), status = {main: {state: 'ok', label: 'a@x', plan: 'plus'}}, use} = {}) {
  const w = {home, status, moves: [], turns: 0, interrupted: 0, signs: {}, freed: [], changes: 0};
  w.gate = new Gate({turns: () => w.turns});
  w.accounts = new Accounts({file: join(home, 'accounts.json'), root: join(home, 'logins'), gate: w.gate, log: () => {},
    status: async id => status[id] ?? {state: 'login_required'}, logout: async id => { status[id] = {state: 'login_required'}; },
    signIn: async id => { mkdirSync(join(home, 'logins', id), {recursive: true}); let heard; return w.signs[id] = {signIn: null, status: async () => status[id] ?? {state: 'login_required'}, async start() { return this.signIn = {url: 'u', userCode: 'C'}; }, async cancel() { this.signIn = null; }, onChange: f => { heard = f; }, end: s => { status[id] = s; heard(s, {signedIn: true}); }}; },
    free: async id => { w.freed.push(id); }, move: (from, to) => { w.moves.push([from, to]); }, ...(use ? {use: (...x) => use(w, ...x)} : {}), interrupt: async () => { w.interrupted++; w.turns = 0; w.gate.changed(); }});
  w.accounts.onChange(() => { w.changes++; });
  w.add = async s => { const {account} = await w.accounts.login(); w.signs[account].end(s); await tick(); return account; };
  return w;
}
const B = {state: 'ok', label: 'b@x', plan: 'pro'};

test('a second account is added beside the first, which stays in use', async t => {
  const w = world(t);
  assert.deepEqual(await w.accounts.list(), {accounts: [{account: 'main', label: 'a@x', plan: 'plus', state: 'ok', selected: true}]});
  const begun = await w.accounts.login();
  assert.deepEqual([begun.url, begun.userCode, w.accounts.pending], ['u', 'C', {url: 'u', userCode: 'C'}]);
  assert.equal((await w.accounts.list()).accounts.length, 1);
  w.signs[begun.account].end(B); await tick();
  assert.deepEqual((await w.accounts.list()).accounts.map(a => [a.label, a.selected ?? false]), [['a@x', true], ['b@x', false]]);
  assert.deepEqual([w.accounts.pending, w.freed, w.changes], [null, [begun.account], 1]);
  // Also after a restart.
  assert.equal((await world(t, w).accounts.list()).accounts.length, 2);
});

test('a sign-in that is cancelled leaves nothing; without a sign-in the first one is filled', async t => {
  const w = world(t), {account} = await w.accounts.login();
  await w.accounts.cancel();
  assert.deepEqual([w.accounts.pending, existsSync(join(w.home, 'logins', account)), (await w.accounts.list()).accounts.length], [null, false, 1]);
  w.status.main = {state: 'login_required'};
  assert.deepEqual([await w.accounts.login(), (await w.accounts.list()).accounts], [{account: 'main', selected: true}, []]);
  mkdirSync(join(w.home, 'logins', 'left'), {recursive: true});
  world(t, w);
  assert.deepEqual(readdirSync(join(w.home, 'logins')), []);
});

test('a switch without turns is done at once, by the name of the account too', async t => {
  const w = world(t), b = await w.add(B);
  assert.deepEqual(await w.accounts.select({account: 'b@x'}), {state: 'ok'});
  assert.deepEqual([w.accounts.selected, w.moves, w.gate.closed], [b, [['main', b]], false]);
  await assert.rejects(w.accounts.select({account: 'nobody'}), {code: 'account_not_found'});
});

test('a switch waits for the turns, can be hurried and taken back', async t => {
  const w = world(t), b = await w.add(B);
  w.turns = 2;
  assert.deepEqual(await w.accounts.select({account: b}), {state: 'waiting', turns: 2});
  assert.deepEqual([(await w.accounts.list()).switching, w.gate.closed, w.moves], [{account: b, turns: 2}, true, []]);
  assert.deepEqual(await w.accounts.select({account: 'main'}), {state: 'ok'});
  assert.deepEqual([(await w.accounts.list()).switching, w.gate.closed], [undefined, false]);
  w.turns = 0; w.gate.changed(); await tick();
  assert.deepEqual(w.moves, []);
  w.turns = 1;
  assert.deepEqual(await w.accounts.select({account: b, interrupt: true}), {state: 'ok'});
  assert.deepEqual([w.interrupted, w.accounts.selected], [1, b]);
});

test('an account whose state cannot be read can be left', async t => {
  const w = world(t), b = await w.add(B);
  await w.accounts.list();
  const {main} = w.status;
  Object.defineProperty(w.status, 'main', {get() { throw new Error('away'); }});
  assert.deepEqual(await w.accounts.select({account: b}), {state: 'ok'});
  assert.deepEqual((await w.accounts.list()).accounts.map(a => a.label), [main.label, 'b@x']);
});

test('a restart while a switch waits comes back with the new account', async t => {
  const w = world(t), b = await w.add(B);
  w.turns = 1;
  await w.accounts.select({account: b});
  const again = world(t, w);
  assert.deepEqual([again.accounts.selected, again.moves, again.gate.closed, (await again.accounts.list()).switching], [b, [['main', b]], false, undefined]);
});

test('a choice that changes while the switch is made is followed', async t => {
  const hold = Promise.withResolvers(), w = world(t, {use: async (w, from, to) => { w.moves.push([from, to]); if (w.moves.length === 1) await hold.promise; }}), b = await w.add(B);
  const first = w.accounts.select({account: b}); await tick();
  const back = w.accounts.select({account: 'main'}); await tick();
  hold.resolve();
  await Promise.all([first, back]);
  assert.deepEqual([w.accounts.selected, w.moves, w.gate.closed], ['main', [['main', b], [b, 'main']], false]);
});

test('an APP that dies in the middle of a switch ends that one first', async t => {
  const w = world(t, {use: () => new Promise(() => {})}), b = await w.add(B), c = await w.add({...B, label: 'c@x'});
  void w.accounts.select({account: b}); await tick();
  void w.accounts.select({account: c}); await tick();
  const again = world(t, w);
  assert.deepEqual([again.moves, again.accounts.selected], [[['main', b], [b, c]], c]);
});

test('two sign-ins at once: the later one stays', async t => {
  const w = world(t), [a, b] = await Promise.all([w.accounts.login(), w.accounts.login()]);
  assert.deepEqual([w.freed, existsSync(join(w.home, 'logins', a.account)), existsSync(join(w.home, 'logins', b.account))], [[a.account], false, true]);
});

test('a switch that fails keeps the account and lets the turns go on', async t => {
  const w = world(t, {use: async () => { throw new Error('disk'); }}), b = await w.add(B);
  await assert.rejects(w.accounts.select({account: b}), /disk/);
  assert.deepEqual([w.accounts.selected, w.gate.closed], ['main', false]);
});

test('signing out takes an account off the list, and ends a switch to it', async t => {
  const w = world(t), b = await w.add(B);
  w.turns = 1;
  await w.accounts.select({account: b});
  await w.accounts.logout({account: b});
  assert.deepEqual([(await w.accounts.list()).accounts.map(a => a.account), w.gate.closed], [['main'], false]);
  w.turns = 0;
  const c = await w.add(B);
  // The one in use: nothing takes its place by itself, and its empty place goes with the next choice.
  await w.accounts.logout({account: 'main'});
  assert.deepEqual([w.accounts.selected, (await w.accounts.list()).accounts.map(a => a.account)], ['main', [c]]);
  await w.accounts.select({account: c});
  assert.deepEqual((await w.accounts.list()).accounts.map(a => a.account), [c]);
});
