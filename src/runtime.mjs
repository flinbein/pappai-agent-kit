// The process of a persistent pappai handler: calls, events and operations as JSON lines on descriptor 3, and the
// streams of a call through the APP's socket.
import { Socket, connect } from 'node:net';
import { readLines } from './lines.mjs';

/** An error a method answers with: its code, message and data reach the caller as they are. */
export class MethodError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'MethodError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** An operation that the controller refused; not an answer to the caller of a method. */
export class OperationError extends Error {
  constructor({code, message, data}) {
    super(message || code);
    this.name = 'OperationError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/**
 * JSON lines over a duplex stream: requests out, their replies in; every other message goes to onMessage.
 * @returns {{send(message: object): void, request(method: string, params?: object): Promise<any>, closed: Promise<void>, close(): void}}
 */
export function createPeer(channel, onMessage = () => {}) {
  const pending = new Map();
  let n = 0, open = true, done;
  const closed = new Promise(r => { done = r; });
  const gone = () => new OperationError({code: 'closed', message: 'The connection to pappai is closed'});
  const finish = () => {
    if (!open) return;
    open = false;
    for (const p of pending.values()) p.reject(gone());
    pending.clear();
    done();
  };
  channel.on('error', finish).on('close', finish).on('end', finish);
  readLines(channel, line => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method !== undefined || !pending.has(m.id)) { onMessage(m); return; }
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p.reject(new OperationError(m.error)); else p.resolve(m.result);
  });
  const send = m => { if (open) channel.write(JSON.stringify(m) + '\n'); };
  return {
    send, closed,
    request: (method, params = {}) => new Promise((resolve, reject) => {
      if (!open) { reject(gone()); return; }
      const id = `op${++n}`;
      pending.set(id, {resolve, reject});
      send({id, method, params});
    }),
    close: () => { finish(); channel.destroy(); },
  };
}

/** A connection as the APP itself, for a process that is not the persistent handler. */
export function connectApp(socketPath = '/run/pappai/rpc.sock', onMessage) {
  const peer = createPeer(connect(socketPath), onMessage);
  return {...peer, call: (node, method, input = {}, options = {}) => peer.request('call', {node, method, input, ...options})};
}

/**
 * @param {object} options
 * @param {Record<string, (input: any, ctx: {id: string, call: any, signal: AbortSignal, stdin(): Promise<Socket>, stdout(): Promise<Socket>}) => any>} options.methods
 * @param {(event: {name: string, from: string, data: any, subscriptionIds: string[]}) => void} [options.onEvent]
 * @param {(error: Error, method: string) => void} [options.onError] an error that is not a MethodError; the caller only learns `internal`
 */
export function createRuntime({methods, onEvent = () => {}, onError = (e, method) => console.error(`${method}: ${e.name} ${e.code ?? ''}`),
  channel = new Socket({fd: 3, readable: true, writable: true}), socketPath = '/run/pappai/rpc.sock'}) {
  const calls = new Map();

  const stream = (call, name, signal) => new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => { socket.write(JSON.stringify({stream: {call, channel: name}}) + '\n'); resolve(socket); });
    socket.once('error', reject);
    socket.on('error', () => {});
    // A socket destroyed before it is connected reports nothing.
    const cancel = () => { socket.destroy(); reject(signal.reason); };
    signal.addEventListener('abort', cancel, {once: true});
    if (signal.aborted) cancel();
  });

  const run = async ({id, method, params}) => {
    const abort = new AbortController();
    calls.set(id, abort);
    let reply;
    try {
      if (!Object.hasOwn(methods, method)) throw new MethodError('unknown_method', `The handler does not serve ${method}`);
      const result = await methods[method](params.input, {id, call: params.call, signal: abort.signal,
        stdin: () => stream(id, 'stdin', abort.signal), stdout: () => stream(id, 'stdout', abort.signal)});
      reply = {id, result: result === undefined ? {} : result};
    } catch (e) {
      // pappai takes no code of its own from a method.
      if (e instanceof MethodError) reply = {id, error: {code: e.code.replace(/^pappai\./, ''), message: e.message, ...(e.data !== undefined ? {data: e.data} : {})}};
      else {
        if (!abort.signal.aborted) onError(e, method);
        reply = {id, error: {code: 'internal', message: 'Internal error'}};
      }
    }
    calls.delete(id);
    if (!abort.signal.aborted) peer.send(reply);
  };

  const peer = createPeer(channel, m => {
    if (m.method === '$.event') onEvent(m.params);
    else if (m.method === '$.cancel') calls.get(m.params.id)?.abort();
    else if (m.method !== undefined && m.id !== undefined) void run(m);
  });
  const closed = peer.closed.then(() => { for (const abort of calls.values()) abort.abort(); });

  return {
    closed,
    close: peer.close,
    /** Calls a method of a node as this APP. */
    call: (node, method, input = {}, options = {}) => peer.request('call', {node, method, input, ...options}),
    me: () => peer.request('me'),
    /** The nodes that this APP sees, with those above them: {nodes: [{id, parentId, type, name}]}. */
    discover: () => peer.request('discover'),
    /** The entries of a folder that this APP sees: {entries: [{name, type}]}. */
    files: path => peer.request('files.list', {path}),
    /**
     * Whether this APP, or the lease `as` that it gave, may do something: {type: 'call', node, method}, {type: 'lease', node}, {type: 'network'}, …
     * With mode "withoutData" the answer is "allowed", "denied" or "dependsOnData".
     */
    check: async (action, options = {}) => { const {allowed, decision} = await peer.request('checkPermissions', {action, ...options}); return decision ?? allowed; },
    publish: (event, data = {}, options = {}) => peer.request('publish', {event, data, ...options}),
    /** Replaces the subscriptions that this handler made for itself. They wake it after its process has ended, until the APP stops. */
    subscribe: async subscriptions => { await peer.request('handler.subscriptions.set', {subscriptions}); },
    /** Stores a secret of this APP; null deletes it. */
    setSecret: (key, value) => peer.request('secret.set', {key, value}),
  };
}
