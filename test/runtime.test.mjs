import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntime, MethodError } from '../src/runtime.mjs';
import { fakeController, settle } from './fake-controller.mjs';

const start = async (t, methods, extra = {}, answer) => {
  const c = await fakeController(t, answer);
  return {c, runtime: createRuntime({methods, channel: c.channel, socketPath: c.socketPath, onError: () => {}, ...extra})};
};

test('answers a call with its result', async t => {
  const {c} = await start(t, {'x.sum': ({a, b}, ctx) => ({sum: a + b, from: ctx.call.from}), 'x.none': () => undefined, 'x.null': () => null});
  c.call('1', 'x.sum', {a: 2, b: 3}); c.call('2', 'x.none'); c.call('3', 'x.null');
  assert.deepEqual(await c.reply('1'), {id: '1', result: {sum: 5, from: 'CALLER'}});
  assert.deepEqual(await c.reply('2'), {id: '2', result: {}});
  assert.deepEqual(await c.reply('3'), {id: '3', result: null});
});

test('a MethodError keeps its code, any other error becomes internal without details', async t => {
  const seen = [];
  const {c, runtime} = await start(t, {
    'x.known': () => { throw new MethodError('x', 'm', {a: 1}); },
    'x.bug': () => { throw new Error('secret'); },
    'x.op': () => runtime.call('NODE', 'y', {}),
  }, {onError: (e, method) => seen.push([method, e.message])}, () => { throw Object.assign(new Error('no'), {code: 'pappai.permission_denied'}); });
  c.call('1', 'x.known'); c.call('2', 'x.bug'); c.call('3', 'x.op'); c.call('4', 'x.unknown');
  assert.deepEqual((await c.reply('1')).error, {code: 'x', message: 'm', data: {a: 1}});
  const internal = {code: 'internal', message: 'Internal error'};
  assert.deepEqual((await c.reply('2')).error, internal);
  // A handler may not answer with a pappai.* code: an operation it did not handle is its own failure.
  assert.deepEqual((await c.reply('3')).error, internal);
  assert.equal((await c.reply('4')).error.code, 'unknown_method');
  assert.deepEqual(seen, [['x.bug', 'secret'], ['x.op', 'no']]);
});

test('$.cancel aborts the signal and no reply follows', async t => {
  let aborted = 0;
  const {c} = await start(t, {'x.wait': (_, {signal}) => new Promise(r => signal.addEventListener('abort', () => { aborted++; r({late: true}); }))});
  c.call('1', 'x.wait');
  await settle();
  c.send({method: '$.cancel', params: {id: '1'}});
  await settle();
  assert.equal(aborted, 1);
  assert.deepEqual(c.lines, []);
});

test('stdin and stdout connect with the call ID', async t => {
  const {c} = await start(t, {'x.cat': async (_, ctx) => {
    const [stdin, stdout] = await Promise.all([ctx.stdin(), ctx.stdout()]);
    for await (const d of stdin) stdout.write(String(d).toUpperCase());
    await new Promise(r => stdout.end(r));
    return {done: true};
  }});
  c.call('7', 'x.cat');
  while (c.streams.filter(s => s.head).length < 2) await settle();
  const of = channel => c.streams.find(s => s.head.stream.channel === channel);
  assert.deepEqual(of('stdin').head, {stream: {call: '7', channel: 'stdin'}});
  assert.deepEqual(of('stdout').head, {stream: {call: '7', channel: 'stdout'}});
  of('stdin').socket.end('hello');
  assert.deepEqual((await c.reply('7')).result, {done: true});
  await settle();
  assert.equal(of('stdout').text, 'HELLO');
});

test('operations and replies share the channel', async t => {
  const {c, runtime} = await start(t, {'x.fast': () => ({ok: 1})}, {}, async (method, params) => {
    if (method === 'call') { await settle(); return {echo: params}; }
    return {};
  });
  const slow = runtime.call('NODE', 'y.get', {q: 1}, {version: '2'});
  c.call('1', 'x.fast');
  assert.deepEqual((await c.reply('1')).result, {ok: 1});
  assert.deepEqual(await slow, {echo: {node: 'NODE', method: 'y.get', input: {q: 1}, version: '2'}});
  await runtime.publish('x.changed', {n: 1}, {to: 'NODE'});
  await runtime.setSecret('k', 'v');
  assert.deepEqual((await c.request('publish')).params, {event: 'x.changed', data: {n: 1}, to: 'NODE'});
  assert.deepEqual((await c.request('secret.set')).params, {key: 'k', value: 'v'});
});

test('events reach onEvent', async t => {
  const events = [];
  const {c} = await start(t, {}, {onEvent: e => events.push(e)});
  c.send({method: '$.event', params: {name: 'n', from: 'F', data: {}, subscriptionIds: ['s']}});
  await settle();
  assert.deepEqual(events, [{name: 'n', from: 'F', data: {}, subscriptionIds: ['s']}]);
});

test('a closed channel ends the runtime', async t => {
  let aborted = 0;
  const {c, runtime} = await start(t, {'x.wait': (_, {signal}) => new Promise(r => signal.addEventListener('abort', () => { aborted++; r(); }))}, {}, () => new Promise(() => {}));
  c.call('1', 'x.wait');
  const pending = runtime.call('NODE', 'y');
  await settle();
  c.end();
  await runtime.closed;
  assert.equal(aborted, 1);
  await assert.rejects(pending, {code: 'closed'});
  await assert.rejects(runtime.call('NODE', 'y'), {code: 'closed'});
});

test('only a line feed ends a message, and split UTF-8 survives', async t => {
  const {c} = await start(t, {'x.echo': input => input});
  const text = 'a\u2028b\u2029c\rd €';
  c.call('1', 'x.echo', {text});
  assert.deepEqual((await c.reply('1')).result, {text});
});

test('a call cancelled while its stream connects does not wait for it', async t => {
  let stream;
  const {c} = await start(t, {'x.cat': async (_, ctx) => { stream = ctx.stdin().then(() => 'open', e => e.name); await stream; }});
  // Both in one chunk: the cancellation comes before the socket is connected.
  c.channel.push([{id: '9', method: 'x.cat', params: {input: {}, call: {id: '9'}}}, {method: '$.cancel', params: {id: '9'}}].map(m => JSON.stringify(m) + '\n').join(''));
  await settle();
  assert.equal(await Promise.race([stream, new Promise(r => setTimeout(r, 1000, 'stuck'))]), 'AbortError');
});

test('subscribe replaces the subscriptions of the handler', async t => {
  const list = [{id: 'a', node: 'BOT', events: 'x.*'}];
  const {c, runtime} = await start(t, {}, {}, (method, {subscriptions}) => {
    if (!subscriptions.length) throw Object.assign(new Error('no'), {code: 'pappai.app_stopped'});
    return {};
  });
  assert.equal(await runtime.subscribe(list), undefined);
  assert.deepEqual((await c.request('handler.subscriptions.set')).params, {subscriptions: list});
  await assert.rejects(runtime.subscribe([]), {name: 'OperationError', code: 'pappai.app_stopped'});
});

test('check asks for itself or for a lease, with the data or without', async t => {
  const {c, runtime} = await start(t, {}, {}, (_, p) => p.mode ? {decision: 'dependsOnData'} : {allowed: true});
  const action = {type: 'event', node: 'N', event: 'x'};
  assert.equal(await runtime.check(action), true);
  assert.equal(await runtime.check(action, {as: 'LEASE', mode: 'withoutData'}), 'dependsOnData');
  assert.deepEqual(c.lines.map(m => m.params), [{action}, {action, as: 'LEASE', mode: 'withoutData'}]);
});

test('a code of pappai that a method passes on loses its prefix, which pappai accepts from nobody', async t => {
  const c = await fakeController(t);
  createRuntime({channel: c.channel, socketPath: c.socketPath, methods: {fails: () => { throw new MethodError('pappai.not_found', 'gone', {a: 1}); }}});
  c.call('1', 'fails');
  assert.deepEqual((await c.reply('1')).error, {code: 'not_found', message: 'gone', data: {a: 1}});
});

test('methods that the APP adds are found by fallback', async t => {
  const {c, runtime} = await start(t, {'x.own': () => 'own'}, {fallback: name => (name.startsWith('tools.') ? input => [name, input] : undefined)});
  await runtime.update({features: {'tools.a': {type: 'method'}, 'tools.b': null}});
  assert.deepEqual((await c.request('update')).params, {features: {'tools.a': {type: 'method'}, 'tools.b': null}});
  c.call('1', 'tools.a', {q: 1}); c.call('2', 'x.own'); c.call('3', 'other');
  assert.deepEqual((await c.reply('1')).result, ['tools.a', {q: 1}]);
  assert.equal((await c.reply('2')).result, 'own');
  assert.equal((await c.reply('3')).error.code, 'unknown_method');
});

test('sleep waits for the calls that this process has accepted', async t => {
  let finish;
  const order = [];
  const {c, runtime} = await start(t, {'x.slow': () => new Promise(r => { finish = r; })}, {}, () => { c.call('late', 'x.slow'); return {}; });
  const slept = runtime.sleep().then(() => order.push('asleep'));
  await c.request('handler.sleep');
  await settle();
  assert.equal(runtime.active, 1);
  assert.deepEqual(order, []);
  finish('done');
  assert.equal((await c.reply('late')).result, 'done');
  await slept;
  assert.equal(runtime.active, 0);
});

test('an answer that is too long for a line becomes an error', async t => {
  const {c} = await start(t, {'x.long': () => 'ы'.repeat(8.5 * 2 ** 20), 'x.fits': () => 'a'.repeat(9 * 2 ** 20)});
  c.call('1', 'x.long'); c.call('2', 'x.fits');
  assert.equal((await c.reply('1')).error.code, 'result_too_large');
  assert.equal((await c.reply('2')).result.length, 9 * 2 ** 20);
});
