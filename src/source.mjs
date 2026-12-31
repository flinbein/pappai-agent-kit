// What the form of a terminal method asks about the sessions of other APPs: who has some, what one of them would bring, and
// the import itself. All of it is read with the permissions of the caller, so the form shows nothing that they may not see.
import { PassThrough } from 'node:stream';
import { MethodError } from './runtime.mjs';
import { callStreams as startCall, HISTORY } from './transfer.mjs';

const KNOWN = {openai: 'OpenAI', anthropic: 'Anthropic'};
/** Whom a format belongs to: `codex/openai`, `codex/api.example.com/v1`. */
const providerOf = formats => { const own = formats.find(f => f !== HISTORY)?.split('/').slice(1).join('/'); return own ? KNOWN[own] ?? own : null; };
/** Another APP may answer anything. */
const number = v => Number.isFinite(v) ? v : 0;
const levelOf = format => format === HISTORY ? 'history' : 'full';

/**
 * @param {object} options
 * @param {string} options.self
 * @param {string | null} options.lent the lease of the window
 * @param {(lease: string, onMessage: Function) => Promise<{request: Function, close(): void}>} options.connect
 * @param {() => Promise<object[]>} options.nodes what the caller sees
 * @param {() => Promise<object>} options.status agent.status of this APP
 * @param {(cwd: string) => Promise<string>} options.place checks the folder and gives the lease that a new session works with
 * @param {(what: {stream: import('node:stream').Readable, lease: string, settings: object}, signal?: AbortSignal) => Promise<object>} options.take the import of this APP
 */
export function createSources({self, lent, connect, nodes, status, place, take, callStreams = startCall, waitMs = 5000}) {
  const known = new Map();
  const asCaller = async run => {
    if (!lent) throw new MethodError('lease_required', 'Sessions of other APPs are read with your permissions: start this method with them');
    const peer = await connect(lent, () => {});
    try { return await run((node, method, input) => peer.request('call', {node, method, input})); } finally { peer.close(); }
  };
  /** Only an agent answers agent.status, and one that hangs keeps nobody waiting. */
  async function ask(call, node) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new MethodError('timeout', 'The APP does not answer')), waitMs); });
    try {
      const {provider, account, transfer} = await Promise.race([call(node, 'agent.status', {}), late]);
      const found = {agent: provider.name, gives: transfer?.gives ?? null, service: account.service, state: account.state};
      known.set(node, found);
      return found;
    } finally { clearTimeout(timer); }
  }
  const learn = (call, node) => known.get(node) ?? ask(call, node);
  /** The sessions of the terminal too, for who may read them; otherwise those of the caller. */
  async function read(call, node, name, input) {
    const {agent} = await learn(call, node), all = `${agent}.sessions.${name}`;
    try { return {method: all, result: await call(node, all, input)}; } catch (e) {
      if (e.code !== 'pappai.permission_denied') throw e;
      const method = `agent.session.${name}`;
      return {method, result: await call(node, method, input)};
    }
  }

  return {
    sources: () => asCaller(async call => {
      const apps = (await nodes()).filter(n => n.type === 'app' && n.id !== self);
      const found = await Promise.all(apps.map(async ({id, name}) => {
        const s = await ask(call, id).catch(() => null);
        if (!s) return [];
        const problem = s.gives ? null : s.state === 'unconfigured' ? 'It has no account yet' : 'It cannot give its sessions away: it may need an update';
        return [{node: id, name, agent: s.agent, ...(s.service ? {service: s.service} : {}), ...(problem ? {problem} : {})}];
      }));
      return found.flat();
    }),

    sourceSessions: ({node, ...page}) => asCaller(async call => {
      const {result: {sessions, cursor}} = await read(call, node, 'list', page);
      return {sessions: sessions.map(({session, title, preview, updatedAt, turn}) => ({session, title, preview, updatedAt, turn})), ...(cursor ? {cursor} : {})};
    }),

    /** What would go over. away: to another provider than the one that has seen it. */
    sourceSession: ({node, session}) => asCaller(async call => {
      const [{gives}, {result}, {transfer, account}] = await Promise.all([learn(call, node), read(call, node, 'export', {session}), status()]);
      const {formats, tokens, window} = result, takes = transfer?.takes ?? [];
      return {...(tokens ? {tokens: number(tokens)} : {}), ...(window ? {window: number(window)} : {}), away: !gives?.some(f => f !== HISTORY && takes.includes(f)), to: account.service ?? providerOf(takes),
        levels: formats.filter(f => takes.includes(f.format)).map(({format, bytes, messages, actions, loses}) => ({format, level: levelOf(format), bytes: number(bytes), messages: number(messages), actions: number(actions), loses: Array.isArray(loses) ? loses.map(String) : []}))};
    }),

    async importSession({node, session, format, cwd, instructions}, {signal} = {}) {
      // It also tells whether the session can be read now, before anything is made here.
      const {method} = await asCaller(call => read(call, node, 'export', {session}));
      const lease = await place(cwd), stop = new AbortController(), stream = new PassThrough();
      const reading = callStreams(lent, node, method, {session, format}, {stdout: stream, signal: AbortSignal.any([stop.signal, ...(signal ? [signal] : [])])}).then(() => null, e => e);
      // A refusal may come before a byte does.
      void reading.then(e => { if (e) stream.end(); });
      try {
        const {session: made, warnings} = await take({stream, lease, settings: {cwd, ...(instructions?.trim() ? {instructions} : {})}}, signal);
        return {session: made, ...(warnings ? {warnings} : {})};
      } catch (e) {
        // What arrived is not whole because the other APP stopped: its reason is the one to tell.
        const why = e.code === 'invalid_package' ? await reading : null;
        // `closed` is only this end.
        throw why && why.code !== 'closed' ? new MethodError(why.code ?? 'internal', why.message, why.data) : e;
      } finally { stop.abort(); }
    },
  };
}
