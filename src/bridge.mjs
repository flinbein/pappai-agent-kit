// An MCP server on stdio for an agent, over a streaming method of pappai such as mcp.use. Agents do not restart an MCP
// server that went away, so the bridge outlives the connection: it opens a new one and repeats the handshake.
import { spawn } from 'node:child_process';
import { readLines } from './lines.mjs';

const FINAL = new Set(['pappai.permission_denied', 'pappai.lease_revoked', 'pappai.not_found', 'pappai.invalid_input']);
const LOST = {code: -32000, message: 'The MCP connection was lost; the call may have run'};
// A connection that worked this long starts the delays over.
const STABLE_MS = 10_000;

/**
 * @param {object} options
 * @param {import('node:stream').Readable} options.input the agent's messages
 * @param {import('node:stream').Writable} options.output
 * @param {() => {stdin: import('node:stream').Writable, stdout: import('node:stream').Readable, closed: Promise<{error?: {code: string, message?: string}}>, kill(): void}} options.connect
 * @param {(message: string) => void} [options.log]
 * @param {number[]} [options.delays] before each attempt to connect again; the last one repeats
 * @param {number} [options.waitMs] how long a request waits for a connection
 * @returns {Promise<{exitCode: number, error?: {code: string, message?: string}}>}
 */
export function createBridge({input, output, connect, log = () => {}, delays = [250, 1000, 5000, 15000, 30000], waitMs = 30_000}) {
  return new Promise(resolve => {
    let conn = null, ready = false, ended = false, attempt = 0, replays = 0, timer, lastError;
    let initialize = null;      // the agent's request, repeated on every new connection
    let answered = false, initialized = false;
    const inflight = new Map(); // JSON of the id → the request
    const waiting = new Map();  // JSON of the id → {message, timer}
    const key = id => JSON.stringify(id);
    const toAgent = m => output.write(JSON.stringify({jsonrpc: '2.0', ...m}) + '\n');
    const toServer = m => conn.stdin.write(JSON.stringify(m) + '\n');

    const end = result => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      for (const w of waiting.values()) clearTimeout(w.timer);
      conn?.kill();
      resolve(result);
    };
    const forward = m => { inflight.set(key(m.id), m); toServer(m); };
    const becomeReady = () => {
      ready = true;
      for (const [k, w] of waiting) { clearTimeout(w.timer); waiting.delete(k); forward(w.message); }
    };

    const open = () => {
      const mine = conn = connect();
      const since = Date.now();
      let replay;
      mine.stdin.on?.('error', () => {});
      readLines(mine.stdout, line => {
        if (conn !== mine || ended) return;
        let m;
        try { m = JSON.parse(line); } catch { return; }
        if (m === null || typeof m !== 'object') return;
        if (m.method !== undefined) { toAgent(m); return; }
        if (m.id === undefined) return;
        if (replay !== undefined && m.id === replay) {
          replay = undefined;
          if (m.error) { lastError = m.error; mine.kill(); return; }
          if (initialized) toServer({jsonrpc: '2.0', method: 'notifications/initialized'});
          becomeReady();
          toAgent({method: 'notifications/tools/list_changed'});
          return;
        }
        const request = inflight.get(key(m.id));
        if (!request) return;
        inflight.delete(key(m.id));
        if (request === initialize && m.result) {
          answered = true;
          if (m.result.capabilities?.tools) m.result.capabilities.tools.listChanged = true;
          toAgent(m);
          becomeReady();
        } else toAgent(m);
      });
      mine.closed.then(({error}) => {
        if (conn !== mine || ended) return;
        conn = null;
        ready = false;
        if (error) lastError = error;
        for (const [k, m] of inflight) if (m !== initialize || answered) { inflight.delete(k); toAgent({id: m.id, error: LOST}); }
        if (error && FINAL.has(error.code)) {
          const refusal = {code: -32000, message: `The MCP connection is not available: ${error.message ?? error.code}`};
          for (const m of [...inflight.values(), ...[...waiting.values()].map(w => w.message)]) toAgent({id: m.id, error: refusal});
          end({exitCode: 1, error});
          return;
        }
        if (Date.now() - since > STABLE_MS) attempt = 0;
        const delay = delays[Math.min(attempt++, delays.length - 1)];
        log(`connection closed${error ? `: ${error.message ?? error.code}` : ''}; next attempt in ${delay} ms`);
        timer = setTimeout(open, delay);
      });
      if (!initialize) ready = true;
      else if (answered) toServer({...initialize, id: replay = `bridge-${++replays}`});
      else forward(initialize);
    };

    readLines(input, line => {
      if (ended) return;
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m === null || typeof m !== 'object') return;
      if (m.method === undefined) { if (ready) toServer(m); return; }
      if (m.id === undefined) {
        if (m.method === 'notifications/initialized') initialized = true;
        if (m.method === 'notifications/cancelled') {
          const w = waiting.get(key(m.params?.requestId));
          if (w) { clearTimeout(w.timer); waiting.delete(key(m.params.requestId)); }
          // A cancelled request gets no reply, from a lost connection either.
          else inflight.delete(key(m.params?.requestId));
        }
        if (ready) toServer(m);
        return;
      }
      if (m.method === 'initialize') { initialize = m; answered = false; ready = false; if (conn) forward(m); else inflight.set(key(m.id), m); return; }
      if (ready) { forward(m); return; }
      waiting.set(key(m.id), {message: m, timer: setTimeout(() => {
        waiting.delete(key(m.id));
        toAgent({id: m.id, error: {code: -32000, message: `The MCP connection is not available: ${lastError?.message ?? lastError?.code ?? 'no answer'}`}});
      }, waitMs)});
    });
    input.on('end', () => end({exitCode: 0}));
    input.on('close', () => end({exitCode: 0}));
    open();
  });
}

/** connect() for createBridge: one `pappai call` of a method with stdin and stdout. */
export function pappaiCall({lease, node, method = 'mcp.use', input = {}, command = 'pappai', prefix = []}) {
  return spawnMcp(command, [...prefix, ...(lease ? ['--as', lease] : []), 'call', node, method, JSON.stringify(input), '--stdin', '--stdout']);
}

/** connect() for createBridge: any program that speaks MCP on stdio and reports a failure as JSON on stderr, as pappai does. */
export function spawnMcp(command, args) {
  return () => {
    const child = spawn(command, args, {stdio: ['pipe', 'pipe', 'pipe']});
    let errors = '';
    child.stderr.on('data', d => { errors = (errors + d).slice(-8192); });
    const closed = new Promise(resolve => {
      child.on('error', e => resolve({error: {code: 'spawn_failed', message: e.message}}));
      child.on('close', code => {
        const lines = errors.trim().split('\n');
        const error = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).findLast(v => typeof v?.code === 'string');
        resolve(error ? {error} : code ? {error: {code: 'failed', message: lines.at(-1) || `pappai exited with status ${code}`}} : {});
      });
    });
    return {stdin: child.stdin, stdout: child.stdout, closed, kill: () => child.kill()};
  };
}
