// The skills of a session, in the format that Codex and Claude share: a folder with SKILL.md. Everything is read with the
// rights of the session's lease.
import { posix } from 'node:path';
import { MethodError, createPeer } from './runtime.mjs';
import { connect } from 'node:net';

const PLACES = ['.agents/skills', '.claude/skills'];

/** The files of a lease that this APP holds. Close it when done. */
export async function leaseFiles(lease, socketPath = '/run/pappai/rpc.sock') {
  const peer = createPeer(connect(socketPath));
  try { await peer.request('as', {node: lease}); } catch (e) { peer.close(); throw e; }
  return {stat: path => peer.request('files.stat', {path}), list: path => peer.request('files.list', {path}), close: peer.close};
}

/**
 * @param {{stat(path: string): Promise<{type: string}>, list(path: string): Promise<{entries: {name: string}[]}>}} files
 * @param {{cwd?: string, project: {skills: boolean}, skills: string[]}} settings
 * @returns {Promise<{skills: {name: string, path: string, project: boolean}[], hidden: string[], warnings: {path: string, code: string}[]}>}
 *   skills: one per name; hidden: the folders that lost to them or are switched off; warnings: folders of `skills` that could not be read
 */
export async function findSkills(files, {cwd, project, skills}) {
  const exists = path => files.stat(path).then(() => true, () => false);
  const read = async folder => {
    const {entries} = await files.list(folder);
    const found = await Promise.all(entries.map(async ({name}) => await exists(`${folder}/${name}/SKILL.md`) ? {name, path: `${folder}/${name}`} : null));
    return found.filter(Boolean).sort((a, b) => a.name < b.name ? -1 : 1);
  };
  const dirs = [];
  if (cwd !== undefined) {
    const type = await files.stat(cwd).then(s => s.type, () => null);
    if (type !== 'directory') throw new MethodError('invalid_input', `The lease does not open the directory ${cwd}`, {path: '/settings/cwd'});
    for (let dir = posix.normalize(cwd).replace(/(.)\/$/, '$1'); ; dir = posix.dirname(dir)) {
      dirs.push(dir);
      if (await exists(posix.join(dir, '.git'))) break;
      if (dir === '/') { dirs.length = 1; break; }
    }
  }
  const warnings = [];
  const own = (await Promise.all(dirs.flatMap(dir => PLACES.map(place => read(posix.join(dir, place)).catch(() => []))))).flat();
  const more = (await Promise.all(skills.map(folder => read(folder).catch(e => { warnings.push({path: folder, code: e.code}); return []; })))).flat();
  const taken = new Map(), hidden = [];
  for (const s of own) if (project.skills && !taken.has(s.name)) taken.set(s.name, {...s, project: true}); else hidden.push(s.path);
  for (const s of more) if (!taken.has(s.name)) taken.set(s.name, {...s, project: false}); else hidden.push(s.path);
  return {skills: [...taken.values()], hidden, warnings: warnings.sort((a, b) => skills.indexOf(a.path) - skills.indexOf(b.path))};
}
