import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough, Readable, Writable } from 'node:stream';
import test from 'node:test';
import { MethodError } from '../src/runtime.mjs';
import { asHistory, callStreams, carry, chooseFormat, closing, fileLines, readPackage, writePackage } from '../src/transfer.mjs';

const HEAD = {v: 1, format: 'history', agent: 'codex', title: 'T', turns: 1};
const text = (...lines) => Readable.from([Buffer.from(lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''))]);
const all = async lines => { const got = []; for await (const l of lines) got.push(l); return got; };
const read = async (stream, options) => { const {head, lines} = await readPackage(stream, options); return {head, lines: await all(lines)}; };
async function* from(lines) { yield* lines; }

test('a package keeps its lines and their order', async () => {
  const lines = [{type: 'user', text: 'при\u2028вет\r\n'}, {type: 'assistant', text: 'b'}], pipe = new PassThrough();
  const [got] = await Promise.all([read(pipe), writePackage(pipe, HEAD, from(lines))]);
  assert.deepEqual(got, {head: HEAD, lines});
});

test('a large package waits for a slow reader', async () => {
  let waiting = 0, most = 0, bytes = 0;
  const slow = new Writable({highWaterMark: 1, write(d, _, next) { bytes += d.length; waiting--; setTimeout(next, 1); }});
  const line = {type: 'user', text: 'x'.repeat(2 ** 20)};
  await writePackage(slow, HEAD, (async function* () { for (let i = 0; i < 20; i++) { most = Math.max(most, ++waiting); yield line; } })());
  assert.ok(bytes > 20 * 2 ** 20);
  assert.ok(most <= 3, `${most} lines waited`);
});

test('a reader that goes away ends the writing', async () => {
  let closed = false, seen = 0;
  const gone = new Writable({write(d, _, next) { if (++seen === 3) this.destroy(); else next(); }});
  await assert.rejects(writePackage(gone, HEAD, (async function* () { try { for (;;) yield {type: 'user', text: 'x'}; } finally { closed = true; } })()));
  assert.ok(closed);
});

test('what is no whole package is refused, and the message does not repeat it', async () => {
  const user = {type: 'user', text: 'secret'}, end = {end: true};
  for (const [what, stream] of Object.entries({
    'no end': text(HEAD, user), 'broken line': text(HEAD, '{"type": secret', end), 'later version': text({...HEAD, v: 2}, end), empty: text(), 'only an end': text(end),
    'no object': text(HEAD, '"secret"', end), 'more after the end': text(HEAD, end, user), 'no format': text({...HEAD, format: 5}, end)})) {
    await assert.rejects(read(stream), e => e.code === 'invalid_package' && !e.message.includes('secret'), what);
  }
});

test('a package larger than a session may be is refused before it is read whole', async () => {
  let given = 0;
  const endless = Readable.from((async function* () { yield Buffer.from(JSON.stringify(HEAD) + '\n'); for (;;) { given++; yield Buffer.alloc(1000, 120); } })());
  await assert.rejects(read(endless, {limit: 10_000}), {code: 'agent.session_too_large'});
  assert.ok(given < 100);
});

test('a line of a history keeps only what it may have', () => {
  assert.deepEqual(asHistory({type: 'user', text: 'a', role: 'developer'}), {type: 'user', text: 'a'});
  assert.deepEqual(asHistory({type: 'tool', name: 'x', input: '{}', output: 'o', failed: true, id: '../x'}), {type: 'tool', name: 'x', input: '{}', output: 'o', failed: true});
  assert.deepEqual(asHistory({type: 'turn', time: 5, turn: 'x'}), {type: 'turn', time: 5});
  assert.deepEqual(asHistory({type: 'summary', text: 's'}), {type: 'summary', text: 's'});
  for (const bad of [{type: 'developer', text: 'a'}, {type: 'user'}, {type: 'user', text: 5}, {type: 'tool', name: 'x', input: {}, output: ''}, {type: 'turn', time: 'x'}, {type: 'constructor'}, null]) assert.throws(() => asHistory(bad), {code: 'invalid_package'});
});

test('the first format that both know is chosen', () => {
  assert.equal(chooseFormat(['codex/openai', 'history'], ['history', 'codex/openai']), 'codex/openai');
  assert.equal(chooseFormat(['codex/openai', 'history'], ['history']), 'history');
  assert.equal(chooseFormat(['codex/openai'], ['claude/anthropic']), null);
});

/** Node in the place of the program `pappai`; it gets the same arguments. */
const program = code => (_, args, options) => spawn(process.execPath, ['-e', code, '--', ...args], options);

test('a call through a lease carries its streams, its result and a refusal', async () => {
  const count = program(`let n = 0; process.stdin.on('data', d => n += d.length).on('end', () => console.log(JSON.stringify({n, args: process.argv.slice(1)})))`);
  const big = Readable.from((async function* () { for (let i = 0; i < 20; i++) yield Buffer.alloc(2 ** 20); })());
  assert.deepEqual(await callStreams('L', 'N', 'm', {a: 1}, {stdin: big}, count), {n: 20 * 2 ** 20, args: ['--as', 'L', 'call', 'N', 'm', '{"a":1}', '--stdin']});
  const out = new PassThrough(), read = (async () => { let n = 0; for await (const p of out) n += p.length; return n; })();
  assert.deepEqual(await callStreams('L', 'N', 'm', {}, {stdout: out}, program(`process.stdout.write(Buffer.alloc(${5 * 2 ** 20}))`)), {});
  assert.equal(await read, 5 * 2 ** 20);
  const refuse = program(`console.error(JSON.stringify({code: 'agent.busy', message: 'no', data: {turn: 'T'}})); process.exit(1)`);
  await assert.rejects(callStreams('L', 'N', 'm', {}, {stdin: Readable.from([Buffer.alloc(2 ** 22)])}, refuse), {code: 'agent.busy', message: 'no', data: {turn: 'T'}});
  await assert.rejects(callStreams('L', 'N', 'm', {}, {}, program('process.exit(3)')), {code: 'closed'});
});

test('a call through a lease ends with the one that it serves', async () => {
  const stay = program('setInterval(() => {}, 1000)'), abort = new AbortController();
  setTimeout(() => abort.abort(), 100);
  await assert.rejects(callStreams('L', 'N', 'm', {}, {signal: abort.signal}, stay), {code: 'closed'});
  const out = new PassThrough();
  setTimeout(() => out.destroy(), 100);
  await assert.rejects(callStreams('L', 'N', 'm', {}, {stdout: out}, stay), {code: 'closed'});
});

test('a package that nobody goes on to read is closed', async () => {
  const pipe = new PassThrough();
  pipe.write(JSON.stringify(HEAD) + '\n');
  const {lines} = await readPackage(pipe);
  await lines.return();
  assert.ok(pipe.destroyed);
});

test('what lines are read from is closed once, whatever happens', async () => {
  let closed = 0;
  const make = lines => closing(lines, () => { closed++; });
  await make(from([1])).return();
  assert.equal(closed, 1);
  assert.deepEqual(await all(make(from([1, 2]))), [1, 2]);
  assert.equal(closed, 2);
  await assert.rejects(all(make((async function* () { yield 1; throw new Error('x'); })())), /x/);
  assert.equal(closed, 3);
});

test('a title is short and has no control characters', async () => {
  const {head} = await read(text({...HEAD, title: `a\n\u001b[31m${'\u{1F600}'.repeat(2 ** 20)}`}, {end: true}));
  assert.ok(head.title.startsWith('a  [31m\u{1F600}'));
  assert.equal([...head.title].length, 200);
});

test('a history that an import would refuse does not leave', async () => {
  await assert.rejects(writePackage(new PassThrough().resume(), HEAD, from([{type: 'tool', name: 'x', input: {a: 1}, output: ''}])), {code: 'invalid_package'});
});

test('the lines of a file are counted', async () => {
  assert.deepEqual(await all(fileLines(from([{a: 1}, {b: 2}]), 100)), ['{"a":1}\n', '{"b":2}\n']);
  await assert.rejects(all(fileLines(from([{a: 'x'.repeat(60)}, {b: 'x'.repeat(60)}]), 100)), {code: 'agent.session_too_large'});
});

test('an APP calls as itself without a lease', async () => {
  const count = (_, args) => spawn(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...args]);
  assert.deepEqual(await callStreams(null, 'N', 'm', {a: 1}, {}, count), ['call', 'N', 'm', '{"a":1}']);
});

test('what one APP writes another one reads, and the reason of the one that stopped is told', async () => {
  const failure = (code, message = code) => new MethodError(code, message), all = async stream => { let s = ''; for await (const c of stream) s += c; return s; };
  assert.equal(await carry({read: async out => { out.end('whole'); }, take: all}), 'whole');
  // The source stops in the middle.
  const cut = async stream => { await all(stream); throw failure('invalid_package'); };
  await assert.rejects(carry({read: async out => { out.write('ha'); throw failure('agent.busy', 'it works'); }, take: cut}), {code: 'agent.busy', message: 'it works'});
  // The source is fine, or only ended with this end.
  await assert.rejects(carry({read: async out => { out.end('x'); }, take: cut}), {code: 'invalid_package'});
  await assert.rejects(carry({read: async out => { out.end('x'); throw failure('closed'); }, take: cut}), {code: 'invalid_package'});
  // A refusal of the one that takes ends the reading.
  let stopped;
  await assert.rejects(carry({read: (_, signal) => new Promise(r => signal.addEventListener('abort', () => { stopped = true; r(); })), take: async () => { throw failure('agent.busy'); }}), {code: 'agent.busy'});
  assert.ok(stopped);
  const abort = new AbortController(), seen = [];
  const going = carry({read: (_, signal) => new Promise(r => signal.addEventListener('abort', () => { seen.push('read'); r(); })), take: (_, signal) => new Promise((_, no) => signal.addEventListener('abort', () => { seen.push('take'); no(failure('closed')); })), signal: abort.signal});
  abort.abort();
  await assert.rejects(going, {code: 'closed'});
  assert.deepEqual(seen.sort(), ['read', 'take']);
});

test('both programs of a move end with it', async () => {
  const children = [], stay = (...x) => { const c = program('setInterval(() => {}, 1000)')(...x); children.push(c); return c; }, abort = new AbortController();
  setTimeout(() => abort.abort(), 100);
  await assert.rejects(carry({signal: abort.signal, read: (stdout, signal) => callStreams(null, 'A', 'm', {}, {stdout, signal}, stay), take: (stdin, signal) => callStreams(null, 'B', 'm', {}, {stdin, signal}, stay)}), {code: 'closed'});
  for (let i = 0; i < 100 && children.some(c => c.exitCode === null && c.signalCode === null); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(children.length === 2 && children.every(c => c.exitCode !== null || c.signalCode !== null));
});
