// Methods on a terminal. pappai starts a process of its own for each call, while the account and the sessions are in the
// persistent one. The process of the call asks it over a socket in the /tmp of the APP which program to run, and runs it on
// its terminal. The window lasts as long as this connection.
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { chmodSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { readLines } from './lines.mjs';
import { MethodError } from './runtime.mjs';

export const TERMINAL_SOCKET = '/tmp/pappai-agent.sock';

/** In the persistent process. agent.openTerminal(method, input, {call}) gives {command, args, warnings?, ended?, close()}. */
export async function serveTerminals({agent, socketPath = TERMINAL_SOCKET, log = m => console.error(m)}) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    let gone = false, window = null;
    const end = () => { if (window) { const {close} = window; window = null; close().catch(e => log(`a terminal was not closed: ${e.message}`)); } };
    socket.on('error', () => {});
    socket.on('close', () => { gone = true; sockets.delete(socket); end(); });
    let asked = false;
    readLines(socket, line => {
      if (asked) return;
      asked = true;
      void (async () => {
        try {
          const {method, input, call} = JSON.parse(line);
          window = await agent.openTerminal(method, input, {call});
          if (gone) { end(); return; }
          const {command, args, warnings = [], ended} = window;
          socket.write(JSON.stringify({run: {command, args}, warnings}) + '\n');
          void ended?.then(() => socket.end());
        } catch (e) {
          if (!(e instanceof MethodError)) log(`a terminal was not opened: ${e.name} ${e.code ?? ''} ${e.message}`);
          socket.end(JSON.stringify({error: e instanceof MethodError ? {code: e.code, message: e.message, data: e.data} : {code: 'internal', message: 'Internal error'}}) + '\n');
        }
      })();
    });
  });
  if (process.platform !== 'win32') rmSync(socketPath, {force: true});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
  return {close: async () => { for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)); }};
}

/** Whether the terminal shows SIXEL images; it says so in its device attributes. */
async function showsImages(stdin, stdout, ms) {
  if (!stdin.isTTY) return false;
  let answer = '', timer;
  stdin.setRawMode(true);
  const found = await new Promise(resolve => {
    const heard = d => { answer += d.toString('latin1'); const m = /\x1b\[\?([\d;]*)c/.exec(answer); if (m) finish(m[1].split(';').slice(1).includes('4')); };
    const finish = v => { clearTimeout(timer); stdin.off('data', heard); stdin.pause(); resolve(v); };
    timer = setTimeout(finish, ms, false);
    stdin.on('data', heard);
    stdout.write('\x1b[c');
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

/**
 * In the process of a call. Returns the exit status of the program; a refusal is a MethodError.
 * `{{TERM}}` in its arguments becomes the name of the terminal, xterm-sixel for one that shows images.
 */
export async function runTerminal({input, call, socketPath = TERMINAL_SOCKET, stdin = process.stdin, stdout = process.stdout, env = process.env, spawn = spawnChild, signal, connectMs = 10_000, askMs = 1000, noticeMs = 3000}) {
  const socket = await reach(socketPath, connectMs);
  const gone = new Promise(r => socket.once('close', r));
  const aborted = new Promise(r => { if (signal?.aborted) r(); signal?.addEventListener('abort', r, {once: true}); });
  try {
    socket.on('error', () => {});
    const answer = new Promise(r => readLines(socket, line => r(JSON.parse(line))));
    socket.write(JSON.stringify({method: call.method, input, call}) + '\n');
    const reply = await Promise.race([answer, gone, aborted]);
    if (signal?.aborted) return 130;
    if (!reply?.run) throw reply?.error ? new MethodError(reply.error.code, reply.error.message, reply.error.data) : new MethodError('account_unavailable', 'This APP has just stopped');
    const {run: {command, args}, warnings} = reply;
    let TERM;
    if (args.some(a => a.includes('{{TERM}}'))) TERM = await showsImages(stdin, stdout, askMs) ? 'xterm-sixel' : env.TERM || 'xterm-256color';
    if (warnings.length) {
      stdout.write(warnings.map(w => `${w}\r\n`).join(''));
      await Promise.race([new Promise(r => setTimeout(r, noticeMs)), aborted]);
    }
    if (signal?.aborted) return 130;
    const child = spawn(command, args.map(a => a.replaceAll('{{TERM}}', TERM)), {stdio: 'inherit'});
    const stop = () => child.kill('SIGINT');
    void gone.then(stop); void aborted.then(stop);
    return await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, sig) => resolve(code ?? (sig === 'SIGINT' ? 130 : 1))); });
  } finally { socket.destroy(); }
}

/** The handler of terminal methods for the manifest; `script` calls terminalProcess(). */
export const terminalHandler = (node, script) => ({
  run: {command: node, args: ['--no-warnings', script], env: {AGENT_INPUT: {$: 'input', json: true}, AGENT_CALL: {$: 'call', json: true}}},
  timeoutMs: null, concurrency: 64,
});

/** The whole process of a call. */
export async function terminalProcess() {
  const abort = new AbortController();
  // The program gets Ctrl+C from the terminal itself; pappai stops a call with the same signal.
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => abort.abort());
  const {AGENT_INPUT, AGENT_CALL, ...env} = process.env;
  try { process.exitCode = await runTerminal({input: JSON.parse(AGENT_INPUT), call: JSON.parse(AGENT_CALL), signal: abort.signal, env, spawn: (command, args, options) => spawnChild(command, args, {...options, env})}); } catch (e) {
    const {code, message, data} = e instanceof MethodError ? e : {code: 'internal', message: 'Internal error'};
    if (code === 'internal') console.error(e);
    process.stdout.write(`${message}\r\n`);
    spawnSync('pappai', ['throw', JSON.stringify({code: code.replace(/^(pappai\.)+/, ''), message, ...(data !== undefined ? {data} : {})})], {stdio: ['ignore', 'ignore', 'inherit']});
  }
  process.exit();
}
