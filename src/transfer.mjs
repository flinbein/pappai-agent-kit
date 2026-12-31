// A session on its way to another APP: JSON lines, the first says what follows, the last that nothing is missing. A package
// comes from whoever calls the import, so nobody trusts what is in it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { finished, pipeline } from 'node:stream/promises';
import { MethodError, OperationError } from './runtime.mjs';

const VERSION = 1;
/** The format that every agent can give and take: messages, tools and summaries, no thoughts. */
export const HISTORY = 'history';

const invalid = (line, what) => new MethodError('invalid_package', `This is not a whole session: ${what}${line ? ` in line ${line}` : ''}`);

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
  for await (const line of lines) await write(line);
  await write({end: true});
  stream.end();
  await over;
}

async function* linesOf(stream, limit) {
  let parts = [], size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.length) > limit) throw new MethodError('agent.session_too_large', 'The session is larger than this APP allows (limits.maxSessionSize)');
    let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let i; (i = rest.indexOf(10)) >= 0; rest = rest.subarray(i + 1)) { yield Buffer.concat([...parts, rest.subarray(0, i)]).toString(); parts = []; }
    if (rest.length) parts.push(rest);
  }
  if (parts.length) yield Buffer.concat(parts).toString();
}

/**
 * The lines end with invalid_package when the package is not whole, so an import must not keep anything before they have ended.
 * @param {import('node:stream').Readable} stream
 * @returns {Promise<{head: {format: string, agent: string, title: string | null, turns: number}, lines: AsyncIterable<object>}>}
 */
export async function readPackage(stream, {limit = Infinity} = {}) {
  const source = linesOf(stream, limit);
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
      head: {v: VERSION, format: head.format, agent: head.agent, title: typeof head.title === 'string' ? head.title : null, turns: Number.isSafeInteger(head.turns) ? head.turns : 0},
      lines: (async function* () {
        try {
          for (;;) {
            const line = await next();
            if (!line) throw invalid(0, 'its end is missing');
            if (line.end === true) break;
            yield line;
          }
          if (await next()) throw invalid(number, 'more after the end');
        } finally { await source.return(); }
      })(),
    };
  } catch (e) { await source.return(); throw e; }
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
 * A call through a lease with the streams of another call: what a profile passes on does not fit into a line of the protocol.
 * Returns the result; a refusal is an OperationError.
 */
export async function callStreams(lease, node, method, input, {stdin, stdout, signal}, start = spawn) {
  const child = start('pappai', ['--as', lease, 'call', node, method, JSON.stringify(input), ...(stdin ? ['--stdin'] : []), ...(stdout ? ['--stdout'] : [])], {stdio: ['pipe', 'pipe', 'pipe']});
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
