// The instructions and the skills of a session, in the format that Codex and Claude share: a folder with SKILL.md. Everything is read with the
// rights of the session's lease.
import { posix } from 'node:path';
import { MethodError } from './runtime.mjs';

const PLACES = ['.agents/skills', '.claude/skills'];

// The skills of a session came first; other packages take it from here.
export { leaseFiles } from './files.mjs';

/** From cwd up to the root of its repository, or cwd alone without one. */
async function projectFolders(files, cwd) {
  if (cwd === undefined) return [];
  const type = await files.stat(cwd).then(s => s.type, () => null);
  if (type !== 'directory') throw new MethodError('invalid_input', `The lease does not open the directory ${cwd}`, {path: '/settings/cwd'});
  const dirs = [];
  for (let dir = posix.normalize(cwd).replace(/(.)\/$/, '$1'); ; dir = posix.dirname(dir)) {
    dirs.push(dir);
    if (await files.stat(posix.join(dir, '.git')).then(() => true, () => false)) return dirs;
    if (dir === '/') return dirs.slice(0, 1);
  }
}

// As much as Codex reads.
const INSTRUCTIONS_BYTES = 32 * 1024;
/**
 * AGENTS.md of every folder of the project, CLAUDE.md where it is missing, the root first. For an agent that does not read them itself.
 * @returns {Promise<{path: string, text: string}[]>} together at most 32 KiB, the rest is cut off
 */
export async function readInstructions(files, {cwd, project}) {
  if (!project.instructions) return [];
  const found = [];
  let left = INSTRUCTIONS_BYTES;
  for (const dir of (await projectFolders(files, cwd)).reverse()) for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const path = posix.join(dir, name), data = await files.read(path, {limit: 2 ** 20}).catch(() => null);
    if (data === null) continue;
    const text = new TextDecoder().decode(data.subarray(0, left), {stream: true}).trim();
    left -= Math.min(left, data.length);
    if (text) found.push({path, text});
    break;
  }
  return found;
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
  const dirs = await projectFolders(files, cwd);
  const warnings = [];
  const own = (await Promise.all(dirs.flatMap(dir => PLACES.map(place => read(posix.join(dir, place)).catch(() => []))))).flat();
  const more = (await Promise.all(skills.map(folder => read(folder).catch(e => { warnings.push({path: folder, code: e.code}); return []; })))).flat();
  const taken = new Map(), hidden = [];
  for (const s of own) if (project.skills && !taken.has(s.name)) taken.set(s.name, {...s, project: true}); else hidden.push(s.path);
  for (const s of more) if (!taken.has(s.name)) taken.set(s.name, {...s, project: false}); else hidden.push(s.path);
  return {skills: [...taken.values()], hidden, warnings: warnings.sort((a, b) => skills.indexOf(a.path) - skills.indexOf(b.path))};
}
