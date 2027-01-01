// A session on its way to another APP: JSON lines, the first says what follows, the last that nothing is missing. A package
// comes from whoever calls the import, so nobody trusts what is in it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { MethodError, OperationError } from './runtime.mjs';

const VERSION = 1, TITLE = 200;
/** The format that every agent can give and take: messages, tools and summaries, no thoughts. */
export const HISTORY = 'history';

const tooLarge = () => new MethodError('agent.session_too_large', 'The session is larger than this APP allows (limits.maxSessionSize)');
const invalid = (line, what) => new MethodError('invalid_package', `This is not a whole session: ${what}${line ? ` in line ${line}` : ''}`);

/** Lines whose return() also closes what they are read from when nobody has begun: a generator runs no `finally` then. */
export function closing(lines, close) {
  let closed = null;
  const end = () => closed ??= Promise.resolve(close());
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      let step;
      try { step = await lines.next(); } catch (e) { await end(); throw e; }
      if (step.done) await end();
      return step;
    },
    async return(value) { try { await lines.return(); } finally { await end(); } return {done: true, value}; },
  };
}

/** The text of a new session file. What a package says in few bytes may take many there. */
export async function* fileLines(rows, limit) {
  let size = 0;
  for await (const row of rows) {
    const line = JSON.stringify(row) + '\n';
    if ((size += Buffer.byteLength(line)) >= limit) throw tooLarge();
    yield line;
  }
}

/** @param {import('node:stream').Writable} stream @param {{format: string, agent: string, title: string | null, turns: number}} head @param {AsyncIterable<object>} lines */
export async function writePackage(stream, head, lines) {
  // A stream that has failed must not leave the source open.
  const abort = new AbortController(), over = finished(stream, {readable: false});
  over.catch(e => abort.abort(e));
  const write = async line => {
    abort.signal.throwIfAborted();
    if (!stream.write(JSON.stringify(line) + '\n')) await once(stream, 'drain', {signal: abort.signal});
  };
  await write({v: VERSION, ...head});
  for await (const line of lines) await write(head.format === HISTORY ? asHistory(line) : line);
  await write({end: true});
  stream.end();
  await over;
}

/** Everybody who lists the sessions gets it. */
const titleOf = title => [...title.slice(0, 2 * TITLE)].slice(0, TITLE).join('').replace(/\p{Cc}/gu, ' ');

async function* linesOf(stream, limit) {
  let parts = [], size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.length) > limit) throw tooLarge();
    let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let i; (i = rest.indexOf(10)) >= 0; rest = rest.subarray(i + 1)) { yield Buffer.concat([...parts, rest.subarray(0, i)]).toString(); parts = []; }
    if (rest.length) parts.push(rest);
  }
  if (parts.length) yield Buffer.concat(parts).toString();
}

/**
 * The lines end with invalid_package when the package is not whole, so an import must not keep anything before they have ended.
 * @param {import('node:stream').Readable} stream
 * @returns {Promise<{head: {format: string, agent: string, title: string | null, turns: number}, lines: AsyncIterable<object>}>} lines.return() closes the stream, also when nobody has read them
 */
export async function readPackage(stream, {limit = Infinity} = {}) {
  const source = linesOf(stream, limit), close = () => { stream.destroy(); };
  // It may fail while nobody reads; the reading tells.
  stream.on('error', () => {});
  let number = 0;
  const next = async () => {
    const {value, done} = await source.next();
    if (done) return null;
    number++;
    let line;
    try { line = JSON.parse(value); } catch { throw invalid(number, 'no JSON'); }
    if (!line || typeof line !== 'object' || Array.isArray(line)) throw invalid(number, 'no object');
    return line;
  };
  try {
    const head = await next();
    if (!head || head.v !== VERSION || typeof head.format !== 'string' || typeof head.agent !== 'string') throw invalid(1, 'an unknown beginning');
    return {
      head: {v: VERSION, format: head.format, agent: head.agent, title: typeof head.title === 'string' ? titleOf(head.title) : null, turns: Number.isSafeInteger(head.turns) ? head.turns : 0},
      lines: closing((async function* () {
        try {
          for (;;) {
            const line = await next();
            if (!line) throw invalid(0, 'its end is missing');
            if (line.end === true) break;
            yield line;
          }
          if (await next()) throw invalid(number, 'more after the end');
        } finally { await source.return(); }
      })(), close),
    };
  } catch (e) { await source.return(); close(); throw e; }
}

const text = v => typeof v === 'string', KINDS = {
  turn: {time: Number.isFinite}, user: {text}, assistant: {text}, summary: {text}, tool: {name: text, input: text, output: text},
};
/** One line of a history with nothing but its known fields. */
export function asHistory(line) {
  const kind = line && Object.hasOwn(KINDS, line.type) ? KINDS[line.type] : null;
  if (!kind || !Object.entries(kind).every(([name, fits]) => fits(line[name]))) throw invalid(0, 'an unknown kind of line');
  return {type: line.type, ...Object.fromEntries(Object.keys(kind).map(name => [name, line[name]])), ...(line.type === 'tool' && line.failed === true ? {failed: true} : {})};
}

/** The first that the other side takes; the more complete come first. */
export const chooseFormat = (gives, takes) => gives.find(f => takes.includes(f)) ?? null;

const textOf = async stream => { const parts = []; for await (const p of stream) parts.push(p); return Buffer.concat(parts).toString(); };
/**
 * A call through a lease, or as this APP without one, with the streams of another call: what a profile passes on does not fit into a line of the protocol.
 * Returns the result; a refusal is an OperationError.
 */
export async function callStreams(lease, node, method, input, {stdin, stdout, signal}, start = spawn) {
  const child = start('pappai', [...(lease === null ? [] : ['--as', lease]), 'call', node, method, JSON.stringify(input), ...(stdin ? ['--stdin'] : []), ...(stdout ? ['--stdout'] : [])], {stdio: ['pipe', 'pipe', 'pipe']});
  const stop = () => child.kill();
  signal?.addEventListener('abort', stop, {once: true});
  if (signal?.aborted) stop();
  try {
    const status = new Promise(resolve => { child.once('error', () => resolve(null)); child.once('close', resolve); });
    // A refusal may come before everything is sent, and a caller may go away; the status tells.
    if (stdin) void pipeline(stdin, child.stdin).catch(() => {}); else child.stdin.end();
    const [code, answer, failure] = await Promise.all([status, stdout ? pipeline(child.stdout, stdout).then(() => '{}', () => { stop(); return null; }) : textOf(child.stdout), textOf(child.stderr)]);
    if (code === 0 && answer !== null) return JSON.parse(answer);
    let error;
    try { error = JSON.parse(failure.trim().split('\n').at(-1)); } catch { /* no answer of pappai */ }
    throw new OperationError(typeof error?.code === 'string' ? error : {code: 'closed', message: 'The call has ended'});
  } finally { signal?.removeEventListener('abort', stop); }
}

/**
 * Leads a session from one APP to another and returns what the second one answers. Both end with the signal.
 * @template T
 * @param {{read(stdout: PassThrough, signal: AbortSignal): Promise<any>, take(stdin: PassThrough, signal: AbortSignal): Promise<T>, signal?: AbortSignal}} options
 */
export async function carry({read, take, signal}) {
  const stop = new AbortController(), both = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]), stream = new PassThrough();
  const reading = read(stream, both).then(() => null, e => e);
  // A refusal may come before a byte does.
  void reading.then(e => { if (e) stream.end(); });
  try { return await take(stream, both); } catch (e) {
    // What arrived is not whole because the other APP stopped: its reason is the one to tell.
    const why = e.code === 'invalid_package' ? await reading : null;
    // `closed` is only this end.
    throw why && why.code !== 'closed' ? new MethodError(why.code ?? 'internal', why.message, why.data) : e;
  } finally { stop.abort(); }
}
