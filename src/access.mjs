// What the main APP checks when a profile calls it, and the lease with the MCP connections that a profile gives it.
import { isDeepStrictEqual } from 'node:util';
import { MethodError } from './runtime.mjs';

/**
 * The leases that a profile names in a call of account.*. Without the check a profile that learned the ID of
 * somebody's lease could work through it, because the main APP holds that lease for another profile.
 * @returns {Promise<object | null>} the data of $.lease.get of userLease
 */
export async function checkAccount(runtime, {call, userLease, mcpLease, self}) {
  // A profile makes these calls for itself; one that is restricted by other nodes is made for somebody else.
  if (!call.lease || call.restrictedBy?.length) throw new MethodError('permission_denied', 'These methods work only through the lease of a profile');
  const refused = () => new MethodError('permission_denied', 'The lease is not available');
  // An agent in a session of the main APP acts through a lease that the main APP holds, as it holds the leases of everybody.
  if (call.holder === self) throw new MethodError('permission_denied', 'These methods work only through the lease of a profile');
  const read = async id => {
    try {
      const [node, data] = await Promise.all([runtime.call(id, '$.node.get'), runtime.call(id, '$.lease.get')]);
      if (node.type !== 'lease' || !data.to.includes(self)) throw refused();
      return {...data, lessor: node.parentId};
    } catch (e) {
      if (['pappai.permission_denied', 'pappai.not_found', 'pappai.invalid_input'].includes(e.code)) throw refused();
      throw e;
    }
  };
  const [user, mcp] = await Promise.all([userLease === undefined ? null : read(userLease), mcpLease === undefined ? null : read(mcpLease)]);
  if (user && !user.to.includes(call.holder)) throw refused();
  if (mcp && mcp.lessor !== call.holder) throw refused();
  return user;
}

/** The rules that let the main APP open the MCP connections of a profile, each only with its filter. */
export const mcpRules = mcp => mcp.map(({node, tools}) =>
  ({node, methods: tools ? {'mcp.use': {properties: {tools: {const: tools}}, required: ['tools']}} : 'mcp.use'}));

const GONE = new Set(['pappai.not_found', 'pappai.lease_revoked']);

/** The lease of an APP for the MCP connections of its configuration. It ends when the APP stops. */
export class McpLease {
  #runtime; #self; #current = null; #queue = Promise.resolve();
  constructor(runtime, self) { this.#runtime = runtime; this.#self = self; }

  /** Makes the lease fit and returns its ID, null without connections. Calls run one after another. */
  ensure({main, mcp}) {
    const run = this.#queue.then(async () => {
      const rules = mcpRules(mcp);
      if (this.#current && this.#current.main !== main) {
        const {id} = this.#current;
        this.#current = null;
        await this.#runtime.call(id, '$.node.delete', {}).catch(e => { if (!GONE.has(e.code)) throw e; });
      }
      // Somebody may have closed it.
      if (this.#current) await this.#runtime.call(this.#current.id, '$.lease.get').catch(e => { if (!GONE.has(e.code)) throw e; this.#current = null; });
      if (!rules.length && !this.#current) return null;
      if (!this.#current) {
        const {id} = await this.#runtime.call(`${this.#self}/+`, '$.new.lease', {name: 'mcp', to: [main], rpc: rules, delegate: false, bind: 'app'});
        this.#current = {id, main, rules};
      } else if (!isDeepStrictEqual(this.#current.rules, rules)) {
        await this.#runtime.call(this.#current.id, '$.permissions.set', {permissions: rules});
        this.#current.rules = rules;
      }
      return rules.length ? this.#current.id : null;
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}
