import assert from 'node:assert/strict';
import test from 'node:test';
import { accountFeatures, agentFeatures } from '../src/contract.mjs';

const features = agentFeatures({provider: 'codex', title: 'Codex'});
const READS = ['agent.status', 'agent.config.get', 'agent.models', 'agent.session.list', 'agent.session.get', 'agent.session.history', 'agent.session.turn.get'];

test('methods that read are marked, the others are not', () => {
  const marked = Object.keys(features).filter(n => n.startsWith('agent.') && features[n].readOnly);
  assert.deepEqual(marked.sort(), [...READS].sort());
});

test('several accounts are managed by methods, and signing in only where a script can do it', () => {
  const names = of => Object.keys(accountFeatures({name: 'x', title: 'X', ...of}));
  assert.deepEqual(names({}), ['x.accounts', 'x.accounts.list', 'x.accounts.select', 'x.accounts.logout']);
  assert.ok(names({login: 'Open it.'}).includes('x.accounts.login'));
  const withKeys = accountFeatures({name: 'x', title: 'X', login: 'Open it.', key: 'Or give a key.'});
  assert.deepEqual(Object.keys(withKeys['x.accounts.login'].schema.input.properties), ['account', 'key', 'label', 'model', 'effort']);
  assert.deepEqual(withKeys['x.accounts.settings'].schema.input.properties.model.type, ['string', 'null']);
  assert.ok(!names({login: 'Open it.'}).includes('x.accounts.settings'));
});

test('every session method has its twin for profiles', () => {
  for (const name of Object.keys(features).filter(n => n.startsWith('agent.session.') || n === 'agent.sessions.changed')) assert.ok(features[name.replace('agent.', 'account.')], name);
  assert.equal(features['account.execute'].type, 'method');
  assert.equal(features['account.session.history'].readOnly, true);
});

test('a session lease is an ordinary field, never a lease for the call', () => {
  for (const [name, f] of Object.entries(features)) assert.equal(f.lease, undefined, name);
  assert.deepEqual(features['agent.session.create'].schema.input.required, ['lease']);
  const twin = features['account.session.create'].schema.input;
  assert.deepEqual([twin.required, twin.properties.lease], [['userLease'], undefined]);
  for (const n of ['create', 'send', 'run', 'fork', 'compact']) assert.ok(features[`account.session.${n}`].schema.input.properties.mcpLease, n);
});

test('a profile says for whom it asks, everybody else cannot', () => {
  for (const n of ['list', 'get', 'history', 'send', 'run', 'interrupt', 'turn.get', 'rename', 'settings.set', 'fork', 'compact', 'handoff', 'delete']) {
    const own = features[`agent.session.${n}`].schema.input, twin = features[`account.session.${n}`].schema.input;
    assert.deepEqual([own.properties.callers, twin.required.includes('callers')], [undefined, true], n);
  }
});

test('nothing promises what this version does not do', () => {
  const text = JSON.stringify(features);
  for (const n of ['agent.setup', 'agent.terminal', 'agent.console', 'continueAs', 'imagegen']) assert.ok(!text.includes(n), n);
});

test('only a provider that draws has the switch for images', () => {
  const draws = agentFeatures({title: 'Codex', imagegen: true});
  const has = (f, name) => Boolean(f[name].schema.input.properties.imagegen);
  assert.equal(draws['agent.config.set'].schema.input.properties.config.properties.imagegen.type, 'boolean');
  for (const n of ['session.create', 'session.send', 'session.run', 'session.fork', 'execute']) assert.deepEqual([has(draws, `account.${n}`), has(draws, `agent.${n}`), has(features, `account.${n}`)], [true, false, false], n);
  assert.ok(!has(draws, 'account.session.list'));
});

test('only an APP with a handler for terminals offers one', () => {
  const f = agentFeatures({title: 'Codex', terminal: {name: 'codex.terminal', handler: 'tty'}});
  for (const n of ['codex.terminal', 'account.terminal']) assert.deepEqual([f[n].handler, f[n].streams, f[n].timeoutMs, features[n]], ['tty', {terminal: 'required'}, null, undefined]);
  assert.deepEqual([Object.keys(f['codex.terminal'].schema.input.properties), typeof f['codex.terminal'].lease, f['agent.terminal']], [[], 'string', undefined]);
  assert.ok(f['account.terminal'].schema.input.properties.windowLease && f['account.terminal'].schema.input.properties.userLease && f['account.terminal'].schema.input.properties.mcpLease);
});

test('schemas are closed, every feature is described in one line', () => {
  for (const [name, f] of Object.entries(features)) {
    assert.ok(f.description && !f.description.includes('\n'), name);
    if (f.type === 'method') assert.equal(f.schema.input.additionalProperties, false, name);
  }
});

test('the methods of sessions have a group of their own', () => {
  for (const n of ['agent', 'agent.session', 'account', 'account.session']) assert.equal(features[n].type, 'document', n);
});

test('the manual names the terminal only where there is one', () => {
  const f = agentFeatures({title: 'Codex', terminal: {name: 'codex.terminal', handler: 'tty'}});
  assert.match(f.agent.doc, /`codex\.terminal`, on the page Account[\s\S]*Whoever may call `codex\.terminal`/);
  assert.ok(!features.agent.doc.includes('terminal'));
});

test('only an APP that can work with another provider has a field for it', () => {
  const field = options => agentFeatures({title: 'Codex', ...options})['agent.config.set'].schema.input.properties.config.properties.provider;
  assert.deepEqual([field({}), field({provider: true}).required], [undefined, ['baseUrl']]);
});

test('a session travels on the streams of a call', () => {
  const all = agentFeatures({title: 'Codex', terminal: {name: 'codex.terminal', handler: 'terminal'}}), input = n => all[n].schema.input;
  assert.deepEqual(all['agent.session.export'].streams, {stdout: 'optional'});
  assert.deepEqual(all['agent.session.import'].streams, {stdin: 'required'});
  // What it gives away is more than what people read of a session.
  assert.equal(all['agent.session.export'].readOnly, undefined);
  assert.deepEqual(input('agent.session.import').required, ['lease']);
  // The form of a profile imports with what its window lends.
  assert.equal(input('account.session.import').required, undefined);
  assert.ok(['userLease', 'windowLease'].every(n => n in input('account.session.import').properties));
  assert.ok(!('windowLease' in input('agent.session.import').properties) && !('windowLease' in input('account.session.create').properties));
  assert.ok(!('callers' in input('account.session.import').properties));
  assert.deepEqual(input('account.session.export').required, ['session', 'callers']);
  assert.ok(all['codex.sessions.list'].readOnly);
  assert.deepEqual(Object.keys(input('codex.sessions.export').properties), ['session', 'format']);
  assert.equal(features['codex.sessions.list'], undefined);
});
