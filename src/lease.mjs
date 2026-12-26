import { MethodError } from './runtime.mjs';

/**
 * A lease that the caller of a method named by its ID. Without this check a caller could make the APP work through
 * a lease that somebody else gave it. Returns the data of $.lease.get.
 * @param {{call(node: string, method: string): Promise<any>}} runtime
 * @param {{lease: string, call: {from: string}, self: string, delegate?: boolean}} options self: this APP's node ID;
 *   delegate: the APP must be able to pass the lease on
 */
export async function checkLease(runtime, {lease, call, self, delegate = false}) {
  const refused = () => new MethodError('permission_denied', 'The lease is not available');
  if (typeof lease !== 'string') throw refused();
  let node, data;
  try { [node, data] = await Promise.all([runtime.call(lease, '$.node.get'), runtime.call(lease, '$.lease.get')]); } catch (e) {
    if (['pappai.permission_denied', 'pappai.not_found', 'pappai.invalid_input'].includes(e.code)) throw refused();
    throw e;
  }
  if (node.type !== 'lease' || node.parentId !== call.from || !data.to.includes(self)) throw refused();
  if (data.suspended) throw new MethodError('lease_suspended', 'The lease is suspended');
  if (delegate && data.delegate === false) throw new MethodError('lease_delegate', 'The lease must allow delegation');
  return data;
}
