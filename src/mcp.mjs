// The MCP servers of a session: the connections of the APP and the tools of pappai. How the agent reaches them is its own
// matter; here a server that went away comes back without the agent noticing.
import { PassThrough } from 'node:stream';
import { createBridge, spawnMcp } from './bridge.mjs';
import { readLines } from './lines.mjs';

// The two for files are listed by pappai only where a person has a window.
const PAPPAI_TOOLS = ['me', 'discover', 'help', 'call', 'stream_open', 'stream_read', 'stream_write', 'stream_resize', 'stream_close_input', 'stream_cancel', 'send_file', 'request_file'].map(n => `pappai_${n}`).join();
const PROBE_MS = 10_000;
const INITIALIZE = {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'pappai', version: '1'}};

/** The arguments of `pappai` for one server: {node, tools?} is an MCP connection, {pappai: true} the tools of pappai.
 *  Without mcpLease the connections are this APP's own. */
export function serverCommands({lease, mcpLease}, server, session) {
  return server.node ? [...(mcpLease ? ['--as', mcpLease] : []), 'call', server.node, 'mcp.use', JSON.stringify(server.tools ? {tools: server.tools} : {}), '--stdin', '--stdout']
    : ['--as', lease, '--tag', `session=${session}`, 'mcp', '--tools', PAPPAI_TOOLS];
}
const hint = (node, {code, message}) => code === 'pappai.permission_denied' ? `Give this APP the permission ${JSON.stringify({node, methods: 'mcp.use'})}` : message ?? code;
const slug = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);

/**
 * @param {{lease: string, mcpLease: string | null, mcp: {node: string, tools?: object}[], pappai: boolean, names?: Record<string, string>, reserved?: string[],
 *   connect?(server: object, session?: string): Function, log?(message: string): void}} options
 *   names: the names that the servers of this session had before, by node; reserved: names that no server gets
 * @returns {{servers: {name: string, node?: string, upstream: Upstream}[], names: Record<string, string>, bind(session: string): void, probe(): Promise<object[]>, close(): void}}
 */
export function openServers({lease, mcpLease, mcp, pappai, names = {}, reserved = [], connect, log}) {
  const session = Promise.withResolvers();
  connect ??= (server, id) => spawnMcp('pappai', serverCommands({lease, mcpLease}, server, id));
  const taken = new Set(['pappai', ...reserved, ...Object.values(names)]);
  const servers = mcp.map((server, i) => ({...server, name: names[server.node] ?? `mcp_${i + 1}`, upstream: new Upstream(async () => connect(server), log)}));
  if (pappai) servers.push({name: 'pappai', upstream: new Upstream(async () => connect({pappai: true}, await session.promise), log)});
  return {
    servers,
    bind: id => session.resolve(id),
    get names() { return Object.fromEntries(servers.filter(s => s.node).map(s => [s.node, s.name])); },
    /** Connects every MCP connection once and names it after its server. */
    probe: () => Promise.all(servers.filter(s => s.node).map(async server => {
      const {result, error} = await server.upstream.probe(PROBE_MS);
      if (error) return {node: server.node, ok: false, error: {code: error.code, hint: hint(server.node, error)}};
      if (!names[server.node]) {
        const base = slug(result.serverInfo?.name) || server.name;
        let name = base;
        for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
        taken.add(name);
        server.name = name;
      }
      return {node: server.node, ok: true};
    })),
    close: () => { for (const s of servers) s.upstream.close(); },
  };
}

// One MCP server behind a bridge. The handshake with it happens once; the agent gets the remembered answer.
export class Upstream {
  #connect; #log; #input = null; #waiting = new Map(); #id = 0; #hello = null; #closed = false; #failed = [];
  /** Hears that the tools of the server changed. */
  onTools = null;
  /** The answer of the server to the handshake while there is a connection. */
  hello = null;
  constructor(connect, log = () => {}) { this.#connect = connect; this.#log = log; }

  #open() {
    if (this.#input) return;
    const input = this.#input = new PassThrough(), output = new PassThrough();
    readLines(output, line => {
      const m = JSON.parse(line);
      if (m.method !== undefined) {
        // Questions of the server to the user; everything else is only news.
        if (m.id !== undefined) input.write(JSON.stringify({jsonrpc: '2.0', id: m.id, error: {code: -32601, message: 'Not supported'}}) + '\n');
        else if (m.method === 'notifications/tools/list_changed') this.onTools?.();
        return;
      }
      const w = this.#waiting.get(m.id);
      this.#waiting.delete(m.id);
      w?.(m.error ? {error: m.error} : {result: m.result});
    });
    const connect = () => {
      // The bridge wants the streams at once, the program may have to wait for the ID of the session.
      const stdin = new PassThrough(), stdout = new PassThrough();
      let child, killed = false;
      const closed = this.#connect().then(start => {
        if (killed) return {};
        child = start();
        stdin.pipe(child.stdin); child.stdin.on('error', () => {});
        child.stdout.pipe(stdout);
        return child.closed;
      }).then(result => { if (result.error) for (const f of this.#failed.splice(0)) f({error: result.error}); return result; });
      return {stdin, stdout, closed, kill: () => { killed = true; child?.kill(); }};
    };
    createBridge({input, output, connect, log: this.#log}).then(() => {
      if (this.#input !== input) return;
      // A final refusal ended the bridge. The next request tries again: the permission may have been given.
      this.#input = null; this.#hello = this.hello = null;
      for (const w of this.#waiting.values()) w({error: {code: -32000, message: 'The MCP connection is not available'}});
      this.#waiting.clear();
    });
  }

  #ask(method, params, signal) {
    this.#open();
    const id = ++this.#id, input = this.#input;
    return new Promise(resolve => {
      this.#waiting.set(id, resolve);
      signal?.addEventListener('abort', () => { if (this.#waiting.delete(id)) { input.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: id}}) + '\n'); resolve({error: {code: -32800, message: 'Cancelled'}}); } }, {once: true});
      input.write(JSON.stringify({jsonrpc: '2.0', id, method, ...(params !== undefined ? {params} : {})}) + '\n');
    });
  }
  #greet() {
    return this.#hello ??= this.#ask('initialize', INITIALIZE).then(a => {
      if (a.error) { this.#hello = null; return a; }
      this.hello = a.result;
      this.#input?.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      return a;
    });
  }
  async request(method, params, signal) {
    if (this.#closed) return {error: {code: -32000, message: 'The session is closed'}};
    const hello = await this.#greet();
    return method === 'initialize' || hello.error ? hello : this.#ask(method, params, signal);
  }
  /** The handshake, or the first failure to connect: the bridge itself would go on trying. */
  async probe(timeoutMs) {
    let timer;
    const failed = new Promise(r => { this.#failed.push(r); timer = setTimeout(() => r({error: {code: 'mcp_unavailable', message: 'No answer in time'}}), timeoutMs); });
    const answer = await Promise.race([failed, this.#greet().then(async a => a.error ? Promise.race([failed, new Promise(r => setTimeout(r, 50, {error: {code: 'mcp_unavailable', message: a.error.message}}))]) : a)]);
    clearTimeout(timer);
    return answer;
  }
  close() { this.#closed = true; this.#input?.end(); this.#input = null; for (const w of this.#waiting.values()) w({error: {code: -32000, message: 'The session is closed'}}); this.#waiting.clear(); }
}
