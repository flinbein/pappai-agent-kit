// Files with the rights of a lease that this APP holds, or that came with a call.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { connect } from 'node:net';
import { MethodError, createPeer } from './runtime.mjs';

// The limit of pappai for content inside a request.
const PART = 2 ** 20;
const MESSAGES = {'pappai.permission_denied': ['permission_denied', p => `The lease does not give access to ${p}`], 'pappai.not_found': ['not_found', p => `No such file: ${p}`],
  'pappai.wrong_type': ['invalid_input', p => `${p} is not a file`]};

/**
 * @param {(method: string, params: object) => Promise<any>} request sends files.* through the lease
 * Errors are answers for the caller and name the path.
 */
export function fileAccess(request) {
  const ask = async (method, params) => {
    try { return await request(method, params); } catch (e) {
      // Nothing can be done through a lease while one of its paths is not there, not even with the others.
      if (e.data?.reason === 'key_missing') throw new MethodError('not_found', `The lease names ${e.data.path}, which does not exist. For a new file lend its folder, or create the file first`, {path: e.data.path});
      const [code, message] = MESSAGES[e.code] ?? [];
      throw new MethodError(code ?? e.code ?? 'internal', message ? message(params.path) : `${params.path}: ${e.message}`, {path: params.path});
    }
  };
  const denied = path => new MethodError('permission_denied', `The lease does not give write access to ${path}`, {path});
  const notFile = path => new MethodError('invalid_input', `${path} is not a file`, {path});
  const large = (path, limit) => new MethodError('invalid_input', `${path} is larger than ${Math.floor(limit / PART)} MB`, {path});
  /** What a path leads to; files.stat describes a link itself. */
  const follow = async path => {
    for (let at = path, links = 0; ; links++) {
      const found = await ask('files.stat', {path: at});
      if (found.type !== 'symlink') return found;
      if (links === 10) throw notFile(path);
      at = posix.resolve(posix.dirname(at), found.target);
    }
  };
  return {
    /** The whole file; larger than `limit` bytes is an error. */
    async read(path, {limit = Infinity} = {}) {
      // A device has no end, and a pipe may never give a byte.
      const {type, size} = await follow(path);
      if (type !== 'file') throw notFile(path);
      if (size > limit) throw large(path, limit);
      const parts = [];
      for (let offset = 0; ; offset += PART) {
        const part = Buffer.from((await ask('files.read', {path, offset, length: PART, encoding: 'base64'})).content, 'base64');
        // The file may have changed since.
        if (offset + part.length > limit) throw large(path, limit);
        parts.push(part);
        if (part.length < PART) return Buffer.concat(parts);
      }
    },
    /** Whether write() will work, as far as one can tell before it. */
    async check(path) {
      const {mode} = await ask('files.access', {path});
      // pappai answers for the file keys; a lent path in /tmp is not one of them.
      const tmp = mode === 'none' && path.startsWith('/tmp/');
      if (mode !== 'RW' && !tmp) throw denied(path);
      const found = await ask('files.stat', {path}).catch(e => { if (e.code !== 'not_found') throw e; return null; });
      // Adding nothing asks for the right to write and changes nothing.
      if (found?.type === 'file') { await ask('files.write', {path, mode: 'append', content: '', encoding: 'base64'}); return; }
      // write() replaces a link.
      if (found && found.type !== 'symlink') throw notFile(path);
      const folder = posix.dirname(path);
      await ask('files.stat', {path: folder});
      if (!tmp) return;
      // Where /tmp is not lent, every operation gets an empty one that goes away with it, and writing there seems to work.
      const trial = `${folder}/.pappai-check-${randomUUID()}`;
      try {
        await ask('files.write', {path: trial, mode: 'create', content: '', encoding: 'base64'});
        await ask('files.stat', {path: trial});
      } catch (e) { throw ['permission_denied', 'not_found'].includes(e.code) ? denied(path) : e; }
      await ask('files.remove', {path: trial});
    },
    /** Creates the file or replaces its content. */
    async write(path, data) {
      for (let offset = 0; offset === 0 || offset < data.length; offset += PART)
        await ask('files.write', {path, mode: offset ? 'append' : 'replace', content: data.subarray(offset, offset + PART).toString('base64'), encoding: 'base64'});
    },
  };
}

/** The files of a lease, by its ID. Close it when done. */
export async function leaseFiles(lease, socketPath = '/run/pappai/rpc.sock') {
  const peer = createPeer(connect(socketPath));
  try { await peer.request('as', {node: lease}); } catch (e) { peer.close(); throw e; }
  return {...fileAccess(peer.request), stat: path => peer.request('files.stat', {path}), list: path => peer.request('files.list', {path}), close: peer.close};
}
