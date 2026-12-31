// What the form of a terminal method asks about the APP itself: its account, connections and settings, and what there is to
// choose from: nodes, folders and tools. Whoever may call the method may do all of it; nothing here checks rights of its own.
import { posix } from 'node:path';
import { checkLease } from './lease.mjs';
import { MethodError } from './runtime.mjs';

/** The rule of a lease that lets a profile use the account of the APP `main`. */
export const accountRules = main => [{node: main, methods: 'account.**', events: ['agent.status.changed', 'account.**']}];
const sharesAccount = (rules, main) => Array.isArray(rules) && rules.some(r => r.node === main && !r.deny && [r.methods].flat().includes('account.**'));
/** The states in which an account answers, so that a lease is known to be one of an account. */
const ANSWERS = ['ok', 'login_required', 'expired'];

const within = (promise, ms, message) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new MethodError('timeout', message)), ms); })]).finally(() => clearTimeout(timer));
};

/**
 * @param {object} options
 * @param {{call: Function, discover(): Promise<{nodes: object[]}>, files: (path: string) => Promise<{entries: object[]}>}} options.runtime
 * @param {string} options.self
 * @param {object} options.call the call of the method; its `lent` is the lease of the window
 * @param {string} options.title of the agent
 * @param {(lease: string, onMessage: Function) => Promise<{request: Function, close(): void}>} options.connect
 * @param {() => Promise<null | {problem?: string}>} options.lent what the call lends, as of now
 * @param {object} options.agent
 *   status(), config(), save({config, baseVersion}), problem(): what the APP lacks for its account; accountOf(lease): its state;
 *   use(lease), signIn(), pending(), cancelSignIn(), signOut(), models(), logins(): the accounts of this APP or null, addLogin(), selectLogin(), dropLogin(),
 *   keys: accounts may have a key and a model of their own; setLogin(), keyModels({key, provider?}): what an account with this key could choose from; needs(rule, run): names the rule when run() is refused
 */
export function createCenter({runtime, self, call, title, connect, lent, agent, waitMs = 5000}) {
  const window = call.lent ?? null;
  /** One request with the permissions of the caller. */
  const asCaller = async run => { const peer = await connect(window, () => {}); try { return await run(peer); } finally { peer.close(); } };
  const seen = async () => new Map((await runtime.discover()).nodes.map(n => [n.id, n]));
  const nameOf = (nodes, id) => ({id, name: nodes.get(id)?.name ?? null});

  async function shares() {
    const nodes = await seen();
    const found = await Promise.all([...nodes.values()].filter(n => n.type === 'lease' && n.parentId === self).map(async ({id}) => {
      try {
        const [{to}, {permissions}] = await Promise.all([runtime.call(id, '$.lease.get'), runtime.call(id, '$.permissions.get')]);
        return sharesAccount(permissions, self) ? [{lease: id, to: to.map(n => nameOf(nodes, n))}] : [];
      } catch { return []; /* closed since */ }
    }));
    return found.flat();
  }

  return {
    async state() {
      const [{account, mcp, provider}, problem, pending, lends, logins] = await Promise.all([agent.status(), agent.problem(), agent.pending(), lent(), agent.logins()]);
      const {config, version} = agent.config();
      return {account: {...account, ...(problem ? {problem} : {})}, mcp, provider, config, version, signIn: pending, lent: lends, ...(logins ? {logins} : {}), ...(agent.keys ? {keys: true} : {})};
    },
    save: ({config, baseVersion}) => agent.save({config, baseVersion}),

    // ---- The account

    signIn: () => agent.signIn(),
    cancelSignIn: async () => { await agent.cancelSignIn(); return {}; },
    signOut: async () => { await agent.signOut(); return {}; },
    /** The accounts of this APP: one more, another choice, one less. */
    addLogin: input => agent.addLogin(input),
    selectLogin: input => agent.selectLogin(input),
    dropLogin: input => agent.dropLogin(input),
    setLogin: input => agent.setLogin(input),
    keyModels: input => agent.keyModels(input),
    /** The leases that other APPs gave this one and behind which an account answers. */
    async accounts() {
      const nodes = await seen();
      const leases = [...nodes.values()].filter(n => n.type === 'lease' && n.parentId !== self && nodes.get(n.parentId)?.type === 'app');
      const found = await Promise.all(leases.map(async ({id, parentId}) => {
        const {state, label, plan} = await within(agent.accountOf(id), waitMs).catch(() => ({}));
        return ANSWERS.includes(state) ? [{lease: id, main: nameOf(nodes, parentId), state, ...(label ? {label} : {}), ...(plan ? {plan} : {})}] : [];
      }));
      return found.flat();
    },
    async use({lease}) {
      const {state, hint} = await agent.accountOf(lease);
      if (!ANSWERS.includes(state)) throw new MethodError('account_unavailable', `This lease gives no account: ${hint ?? state}`);
      return agent.use(lease);
    },
    shares,
    async share({node}) {
      const {account} = await agent.status();
      if (account.mode !== 'self' || account.state !== 'ok') throw new MethodError('login_required', 'Only an APP that is signed in itself can share its account');
      if (node === self) throw new MethodError('invalid_input', 'This is the APP with the account itself', {path: '/node'});
      if ((await shares()).some(s => s.to.some(n => n.id === node))) throw new MethodError('invalid_input', 'The account is shared with this APP already', {path: '/node'});
      const {id} = await agent.needs({node, lease: true}, () => runtime.call(`${self}/+`, '$.new.lease', {name: `${title} account`, to: [node], rpc: accountRules(self)}));
      return {lease: id};
    },
    async unshare({lease}) {
      if (!(await shares()).some(s => s.lease === lease)) throw new MethodError('not_found', 'The account is not shared through this lease any more');
      await runtime.call(lease, '$.node.delete', {});
      return {};
    },

    // ---- To choose from

    models: async () => within(agent.models(), waitMs * 2, 'The account does not answer'),
    /** Teams, users and APPs that the caller or this APP can see. */
    async nodes() {
      const [mine, theirs] = await Promise.all([runtime.discover().catch(() => ({nodes: []})), window ? asCaller(p => p.request('discover', {})).catch(() => ({nodes: []})) : {nodes: []}]);
      const all = new Map([...mine.nodes, ...theirs.nodes].map(n => [n.id, n]));
      return [...all.values()].filter(n => n.type !== 'lease').map(({id, parentId, type, name}) => ({id, parentId, type, name}));
    },
    /** The tools of an MCP APP. The caller often may read them where the APP may only use them. */
    async tools({node}) {
      const ask = async () => {
        if (window) { try { return await asCaller(p => p.request('call', {node, method: 'mcp.tools', input: {}})); } catch { /* the APP itself may be allowed */ } }
        return agent.needs({node, methods: 'mcp.tools'}, () => runtime.call(node, 'mcp.tools', {}));
      };
      const {tools} = await within(ask(), waitMs * 4, 'The MCP APP does not answer');
      return tools.map(({name, title: shown, description, annotations}) => ({name, ...(shown ? {title: shown} : {}), ...(description ? {description} : {}), readOnly: annotations?.readOnlyHint === true}));
    },
    /** The folders in a folder, as the lease sees them; by default what the call lends, else this APP. */
    async folders({path, lease}) {
      if (typeof path !== 'string' || !path.startsWith('/')) throw new MethodError('invalid_input', 'Give the whole path of the folder', {path: '/path'});
      if (lease) await checkLease(runtime, {lease, call, self});
      const from = lease ?? window;
      let entries;
      try {
        if (from) { const peer = await connect(from, () => {}); try { ({entries} = await peer.request('files.list', {path})); } finally { peer.close(); } } else ({entries} = await runtime.files(path));
      } catch (e) { throw new MethodError(e.code ?? 'internal', `${path} cannot be read${e.code === 'pappai.permission_denied' ? '' : `: ${e.message}`}`); }
      return entries.filter(e => e.type === 'directory').map(e => ({path: posix.join(path, e.name), name: e.name}))
        .sort((a, b) => a.name.startsWith('.') - b.name.startsWith('.') || a.name.localeCompare(b.name));
    },
  };
}
