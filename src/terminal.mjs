// Methods on a terminal. pappai starts a process of its own for each call, while the account and the sessions are in the
// persistent one. The process of the call asks it over a socket in the /tmp of the APP which program to run, and runs it on
// its terminal. The window lasts as long as this connection.
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { chmodSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { readLines } from './lines.mjs';
import { MethodError } from './runtime.mjs';

/** What a form may ask, besides open and close. */
const REQUESTS = ['list', 'leases', 'folder', 'remove', 'interrupt', 'state', 'save', 'signIn', 'cancelSignIn', 'signOut', 'addLogin', 'selectLogin', 'dropLogin', 'setLogin', 'keyModels', 'accounts', 'use', 'share', 'unshare', 'shares', 'models', 'nodes', 'folders', 'tools', 'sources', 'sourceSessions', 'sourceSession', 'importSession'];
export const TERMINAL_SOCKET = '/tmp/pappai-agent.sock';

const failure = (e, log) => {
  if (e instanceof MethodError || e.name === 'OperationError') return {code: e.code, message: e.message, ...(e.data !== undefined ? {data: e.data} : {})};
  log(`a terminal was not served: ${e.name} ${e.code ?? ''} ${e.message}`);
  return {code: 'internal', message: 'Internal error'};
};

/**
 * In the persistent process. agent.openTerminal(method, input, {call}) gives {open(what)} and, for a method with a form, {form} and
 * the functions that the form calls; their second argument has a `signal` for the end of the call. open gives {command, args, warnings?, ended?, close()}; a call has one window at a time.
 * The first request of a connection is `start`; the others come as {id, op, input}.
 */
export async function serveTerminals({agent, socketPath = TERMINAL_SOCKET, log = m => console.error(m)}) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    const left = new AbortController();
    let gone = false, visit = null, window = null, opening = Promise.resolve();
    const end = async () => { const old = window; window = null; await old?.close().catch(e => log(`a terminal was not closed: ${e.message}`)); };
    const send = message => { if (!gone) socket.write(JSON.stringify(message) + '\n'); };
    socket.on('error', () => {});
    socket.on('close', () => { gone = true; left.abort(); sockets.delete(socket); void end(); });
    const open = async (number, what) => {
      await end();
      if (gone) return;
      const {command, args, warnings = [], ended, close, discard} = await visit.open(what);
      const mine = window = {close};
      // Nobody has seen a session that was made for this window.
      if (gone) { await end(); await discard?.().catch(e => log(`an empty session stays: ${e.message}`)); return; }
      void ended?.then(() => { if (window === mine) send({ended: number}); });
      return {command, args, warnings};
    };
    const ask = async ({id, op, input}) => {
      if (op === 'start') {
        if (visit) throw new MethodError('invalid_input', 'The visit has begun');
        visit = await agent.openTerminal(input.method, input.input, {call: input.call});
        return {form: visit.form ?? null};
      }
      if (!visit) throw new MethodError('invalid_input', 'Begin with start');
      if (op === 'open' || op === 'close') return opening = opening.catch(() => {}).then(() => op === 'open' ? open(id, input) : end());
      if (!REQUESTS.includes(op) || !visit[op]) throw new MethodError('invalid_input', `No request ${op}`);
      return visit[op](input, {signal: left.signal});
    };
    readLines(socket, line => {
      const request = JSON.parse(line);
      void ask(request).then(result => send({id: request.id, result: result ?? {}}), e => send({id: request.id, error: failure(e, log)}));
    });
  });
  if (process.platform !== 'win32') rmSync(socketPath, {force: true});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
  return {close: async () => { for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)); }};
}

/** How the terminal shows images: SIXEL is among its device attributes, and one with the protocol of kitty answers a trial
 *  image before them. U=1: the terminal of the panel shows only images that are placed with characters, and answers only for them. */
async function showsImages(stdin, stdout, ms) {
  if (!stdin.isTTY) return {};
  let answer = '', timer;
  stdin.setRawMode(true);
  const found = await new Promise(resolve => {
    const heard = d => { answer += d.toString('latin1'); const m = /\x1b\[\?([\d;]*)c/.exec(answer); if (m) finish({sixel: m[1].split(';').slice(1).includes('4'), kitty: answer.includes('\x1b_Gi=31;OK')}); };
    const finish = v => { clearTimeout(timer); stdin.off('data', heard); stdin.pause(); resolve(v); };
    timer = setTimeout(finish, ms, {});
    stdin.on('data', heard);
    stdout.write('\x1b_Gi=31,s=1,v=1,a=q,U=1,t=d,f=24;AAAA\x1b\\\x1b[c');
  });
  stdin.setRawMode(false);
  return found;
}

async function reach(socketPath, ms) {
  for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, 50))) {
    const socket = connect(socketPath);
    if (await new Promise(r => { socket.once('connect', () => r(true)); socket.once('error', () => r(false)); })) return socket;
    // The persistent process may have just been started.
    if (Date.now() >= end) throw new MethodError('account_unavailable', 'This APP does not answer: it is starting or has failed');
  }
}

/** The requests of a call to its APP. */
function talk(socket) {
  const waiting = new Map(), windows = new Map(), gone = new AbortController();
  let n = 0;
  const lost = () => new MethodError('account_unavailable', 'This APP has just stopped');
  socket.on('error', () => {});
  socket.once('close', () => { gone.abort(); for (const {reject} of waiting.values()) reject(lost()); });
  readLines(socket, line => {
    const {id, result, error, ended} = JSON.parse(line);
    if (ended !== undefined) { windows.get(ended)?.abort(); return; }
    const {resolve, reject} = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new MethodError(error.code, error.message, error.data)); else resolve(result);
  });
  const ask = (op, input) => new Promise((resolve, reject) => {
    if (gone.signal.aborted) return reject(lost());
    const id = ++n;
    // It may be told to end before anybody has read the answer.
    if (op === 'open') windows.set(id, new AbortController());
    waiting.set(id, {resolve: r => resolve(op === 'open' ? {...r, ended: AbortSignal.any([windows.get(id).signal, gone.signal])} : r), reject});
    socket.write(JSON.stringify({id, op, input}) + '\n');
  });
  return {ask, gone: gone.signal};
}

/**
 * In the process of a call. Returns the exit status of the program; a refusal is a MethodError.
 * `{{TERM}}` in its arguments becomes the name of the terminal, xterm-sixel for one that shows SIXEL images, and
 * `{{KITTY}}` becomes 1 for one with the images of kitty, otherwise nothing.
 * openForm(form, api, {signal, gone}) shows the form of a method that has one, and returns the status when it is left.
 */
export async function runTerminal({input, call, socketPath = TERMINAL_SOCKET, stdin = process.stdin, stdout = process.stdout, env = process.env, spawn = spawnChild, openForm = showForm, signal = new AbortController().signal, connectMs = 10_000, askMs = 1000, noticeMs = 3000}) {
  const socket = await reach(socketPath, connectMs);
  const {ask, gone} = talk(socket);
  const aborted = new Promise(r => { if (signal.aborted) r(); signal.addEventListener('abort', r, {once: true}); });
  let shows;
  const look = async () => shows ??= await showsImages(stdin, stdout, askMs).then(({sixel, kitty}) => ({TERM: sixel ? 'xterm-sixel' : env.TERM || 'xterm-256color', KITTY: kitty ? '1' : ''}));
  const open = async what => {
    const {command, args, ...window} = await ask('open', what);
    const place = /\{\{(TERM|KITTY)\}\}/g;
    if (args.some(a => a.search(place) >= 0)) await look();
    return {command, args: args.map(a => a.replaceAll(place, (_, name) => shows[name])), ...window};
  };
  // A call that has ended does not wait for an answer.
  const or = promise => Promise.race([promise, aborted]);
  try {
    const started = await or(ask('start', {method: call.method, input, call}));
    if (signal.aborted) return 130;
    const {form} = started;
    if (form) {
      // The terminal can only be asked before the form takes it.
      await look();
      if (signal.aborted) return 130;
      const api = Object.fromEntries(REQUESTS.map(op => [op, (what = {}) => ask(op, what)]));
      return await openForm(form, {...api, open: async what => ({...await open(what), close: () => ask('close')})}, {signal, gone});
    }
    const window = await or(open({}));
    if (signal.aborted) return 130;
    const {command, args, warnings, ended} = window;
    if (warnings.length) {
      stdout.write(warnings.map(w => `${w}\r\n`).join(''));
      await or(new Promise(r => setTimeout(r, noticeMs)));
      if (signal.aborted) return 130;
    }
    const child = spawn(command, args, {stdio: 'inherit'});
    const stop = () => child.kill('SIGINT'), either = AbortSignal.any([signal, ended]);
    const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, sig) => resolve(code ?? (sig === 'SIGINT' ? 130 : 1))); });
    if (either.aborted) stop(); else either.addEventListener('abort', stop, {once: true});
    return await done;
  } finally { socket.destroy(); }
}

/** The form needs @flinbein/pappai-tui and --experimental-ffi, so only a process that shows it loads it. */
const showForm = async (...args) => (await import('./terminal-form/main.mjs')).showForm(...args);

/** The handler of terminal methods for the manifest; `script` calls terminalProcess(). */
export const terminalHandler = (node, script) => ({
  run: {command: node, args: ['--experimental-ffi', '--no-warnings', script], env: {AGENT_INPUT: {$: 'input', json: true}, AGENT_CALL: {$: 'call', json: true}}},
  timeoutMs: null, concurrency: 64,
});

/** The whole process of a call. */
export async function terminalProcess() {
  const abort = new AbortController();
  // The program gets Ctrl+C from the terminal itself; pappai stops a call with the same signal.
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => abort.abort());
  const {AGENT_INPUT, AGENT_CALL} = process.env;
  // The program does not need them.
  delete process.env.AGENT_INPUT; delete process.env.AGENT_CALL;
  try { process.exitCode = await runTerminal({input: JSON.parse(AGENT_INPUT), call: JSON.parse(AGENT_CALL), signal: abort.signal}); } catch (e) {
    const {code, message, data} = e instanceof MethodError ? e : {code: 'internal', message: 'Internal error'};
    if (code === 'internal') console.error(e);
    spawnSync('pappai', ['throw', JSON.stringify({code: code.replace(/^(pappai\.)+/, ''), message, ...(data !== undefined ? {data} : {})})], {stdio: ['ignore', 'ignore', 'inherit']});
  }
  process.exit();
}
