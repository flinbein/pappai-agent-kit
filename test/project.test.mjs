import assert from 'node:assert/strict';
import test from 'node:test';
import { OperationError } from '../src/runtime.mjs';
import { findSkills, readInstructions } from '../src/project.mjs';

/** A lease that opens these files; `closed` paths are refused. */
function files(paths, closed = []) {
  const all = new Set(paths.flatMap(p => p.split('/').map((_, i, a) => a.slice(0, i + 1).join('/')).filter(Boolean)));
  const check = path => {
    if (closed.some(c => path === c || path.startsWith(`${c}/`))) throw new OperationError({code: 'pappai.permission_denied'});
    if (!all.has(path)) throw new OperationError({code: 'pappai.not_found'});
  };
  const type = path => paths.includes(path) ? 'file' : 'directory';
  return {
    stat: async path => { check(path); return {type: type(path)}; },
    list: async path => { check(path); return {entries: [...all].filter(p => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/')).map(p => ({name: p.slice(path.length + 1), type: type(p)}))}; },
  };
}
const skill = dir => `${dir}/SKILL.md`;
const on = {instructions: true, skills: true};

test('a skill of one name is taken once: near before far, .agents before .claude, the project before other folders', async () => {
  const f = files(['/w/.git/HEAD', skill('/w/.agents/skills/a'), skill('/w/.agents/skills/b'), skill('/w/.claude/skills/b'), skill('/w/.claude/skills/c'),
    skill('/w/sub/.claude/skills/a'), skill('/x/c'), skill('/x/d'), '/x/readme.md', '/x/empty/notes.md', skill('/.agents/skills/outside')]);
  const found = await findSkills(f, {cwd: '/w/sub', project: on, skills: ['/x']});
  assert.deepEqual(found.skills.map(s => s.path), ['/w/sub/.claude/skills/a', '/w/.agents/skills/b', '/w/.claude/skills/c', '/x/d']);
  assert.deepEqual(found.hidden, ['/w/.agents/skills/a', '/w/.claude/skills/b', '/x/c']);
  assert.deepEqual(found.warnings, []);
});

test('without a repository only the working directory counts', async () => {
  const f = files([skill('/w/.agents/skills/far'), skill('/w/sub/.agents/skills/near')]);
  assert.deepEqual((await findSkills(f, {cwd: '/w/sub', project: on, skills: []})).skills.map(s => s.name), ['near']);
});

test('switched off, the skills of the project are hidden and the other folders stay', async () => {
  const f = files(['/w/.git/HEAD', skill('/w/.agents/skills/a'), skill('/w/.claude/skills/b'), skill('/x/a')]);
  const found = await findSkills(f, {cwd: '/w', project: {...on, skills: false}, skills: ['/x']});
  assert.deepEqual([found.skills.map(s => s.path), found.hidden], [['/x/a'], ['/w/.agents/skills/a', '/w/.claude/skills/b']]);
});

test('what the lease does not open is named, and does not stop the rest', async () => {
  const f = files(['/w/.git/HEAD', skill('/w/.agents/skills/a'), skill('/w/.agents/skills/secret'), skill('/x/b')], ['/w/.agents/skills/secret', '/y']);
  const found = await findSkills(f, {cwd: '/w', project: on, skills: ['/y', '/none', '/x']});
  assert.deepEqual(found.skills.map(s => s.name), ['a', 'b']);
  assert.deepEqual(found.warnings, [{path: '/y', code: 'pappai.permission_denied'}, {path: '/none', code: 'pappai.not_found'}]);
  await assert.rejects(findSkills(f, {cwd: '/gone', project: on, skills: []}), {code: 'invalid_input', message: 'The lease does not open the directory /gone'});
  await assert.rejects(findSkills(f, {cwd: skill('/x/b'), project: on, skills: []}), {code: 'invalid_input'});
});

test('without a working directory there is no project', async () => {
  assert.deepEqual(await findSkills(files([skill('/x/b')]), {project: on, skills: ['/x']}), {skills: [{name: 'b', path: '/x/b', project: false}], hidden: [], warnings: []});
});

test('instructions come from every folder of the project, the root first, and CLAUDE.md only where AGENTS.md is missing', async () => {
  const text = {'/AGENTS.md': 'outside', '/w/.git/HEAD': '', '/w/AGENTS.md': ' root \n', '/w/CLAUDE.md': 'no', '/w/a/CLAUDE.md': 'middle', '/w/a/b/AGENTS.md': 'near'};
  const f = {...files(Object.keys(text)), read: async path => { if (!(path in text)) throw new OperationError({code: 'pappai.not_found'}); return Buffer.from(text[path]); }};
  const read = more => readInstructions(f, {cwd: '/w/a/b', project: on, ...more});
  assert.deepEqual(await read(), [{path: '/w/AGENTS.md', text: 'root'}, {path: '/w/a/CLAUDE.md', text: 'middle'}, {path: '/w/a/b/AGENTS.md', text: 'near'}]);
  assert.deepEqual(await read({project: {...on, instructions: false}}), []);
  assert.deepEqual(await read({cwd: undefined}), []);
  text['/w/a/CLAUDE.md'] = 'я'.repeat(40_000);
  const cut = await read();
  assert.deepEqual([cut.length, cut[1].text.includes('\ufffd')], [2, false]);
  assert.ok(Buffer.byteLength(cut[0].text + cut[1].text) <= 32 * 1024);
});
