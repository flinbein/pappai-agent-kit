import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigStore, parseSize, sessionSettings, validateConfig } from '../src/config.mjs';
import { MethodError } from '../src/runtime.mjs';

const at = path => ({code: 'invalid_config', data: {path}});
const rejects = (value, path) => assert.throws(() => validateConfig(value), at(path));

test('an empty configuration gets its defaults', () => {
  assert.deepEqual(validateConfig({}), {mcp: [], pappai: true, defaults: {strict: false, project: {instructions: true, skills: true}, skills: []}});
});

test('MAIN and a profile are told apart by the account', () => {
  assert.deepEqual(validateConfig({account: 'self', limits: {maxSessionSize: '50MB'}}).limits, {maxSessionSize: '50MB', maxActiveTurns: 4, unboundDays: 30});
  assert.deepEqual(validateConfig({account: {lease: 'L'}}).account, {lease: 'L'});
  rejects({account: {lease: 'L'}, limits: {maxActiveTurns: 1}}, '/limits');
  rejects({account: 'other'}, '/account');
});

test('wrong fields are named', () => {
  rejects({colour: 1}, '/colour');
  rejects({defaults: {cwd: 'repo'}}, '/defaults/cwd');
  rejects({defaults: {skills: ['/a', 'b']}}, '/defaults/skills/1');
  rejects({defaults: {project: {hooks: true}}}, '/defaults/project/hooks');
  rejects({defaults: {project: {skills: 'yes'}}}, '/defaults/project/skills');
  rejects({mcp: [{node: 'A'}, {node: 'A'}]}, '/mcp/1/node');
  rejects({mcp: [{node: 'A', tools: {allow: 'x'}}]}, '/mcp/0/tools/allow');
  rejects({limits: {maxSessionSize: '5 apples'}}, '/limits/maxSessionSize');
  rejects({limits: {maxActiveTurns: 0}}, '/limits/maxActiveTurns');
  for (const unboundDays of [0, 1.5, '30']) rejects({limits: {unboundDays}}, '/limits/unboundDays');
});

test('settings of a session go over the defaults field by field', () => {
  const {defaults} = validateConfig({defaults: {model: 'm', instructions: 'Be brief.', cwd: '/w', skills: ['/s']}});
  assert.deepEqual(sessionSettings(defaults, {project: {skills: false}, effort: 'high', instructions: 'Speak French.'}),
    {model: 'm', effort: 'high', cwd: '/w', strict: false, skills: ['/s'], project: {instructions: true, skills: false}, instructions: 'Be brief.\n\nSpeak French.'});
  assert.throws(() => sessionSettings(defaults, {cwd: 'x'}), {code: 'invalid_input', data: {path: '/settings/cwd'}});
});

test('sizes are read in decimal units', () => {
  assert.deepEqual([parseSize('200MB'), parseSize('1.5 GB'), parseSize(1000), parseSize('10KB'), parseSize('x')], [2e8, 1.5e9, 1000, 1e4, null]);
});

test('the store keeps versions, refuses a stale one and survives a restart', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'kit-config-')), 'deep', 'config.json');
  const store = new ConfigStore(file), seen = [];
  store.onChange(c => seen.push(c.account));
  assert.deepEqual(store.get(), {config: validateConfig({}), version: 0});
  assert.deepEqual(await store.set({config: {account: 'self'}, baseVersion: 0}), {version: 1});
  await assert.rejects(store.set({config: {}, baseVersion: 0}), {code: 'version_conflict', data: {version: 1}});
  const both = await Promise.allSettled([store.set({config: {account: {lease: 'A'}}, baseVersion: 1}), store.set({config: {account: {lease: 'B'}}, baseVersion: 1})]);
  assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual(new ConfigStore(file).get(), store.get());
  assert.deepEqual(seen, ['self', {lease: 'A'}]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2);
});

test('a damaged file stops the APP instead of losing the configuration', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'kit-config-')), 'config.json');
  writeFileSync(file, '{"version": 1');
  assert.throws(() => new ConfigStore(file), /config\.json is damaged/);
});

test('a store checks the configuration of another kind of APP with its own function', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pappai-kit-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const validate = value => { if (value.bad) throw new MethodError('invalid_config', 'bad'); return {apps: {}, ...value}; };
  const file = join(dir, 'config.json'), store = new ConfigStore(file, {validate});
  assert.deepEqual(store.get(), {version: 0, config: {apps: {}}});
  await store.set({config: {rules: []}});
  await assert.rejects(store.set({config: {bad: true}}), {code: 'invalid_config'});
  assert.deepEqual(new ConfigStore(file, {validate}).get(), {version: 1, config: {apps: {}, rules: []}});
});

test('the switch for images is there only for a provider that draws', () => {
  assert.equal(validateConfig({}, {imagegen: true}).imagegen, true);
  assert.equal(validateConfig({imagegen: false}, {imagegen: true}).imagegen, false);
  assert.throws(() => validateConfig({imagegen: 1}, {imagegen: true}), {code: 'invalid_config', data: {path: '/imagegen'}});
  assert.throws(() => validateConfig({imagegen: true}), {code: 'invalid_config', data: {path: '/imagegen'}});
  assert.ok(!('imagegen' in validateConfig({})));
});

const own = value => validateConfig(value, {provider: true}), refuses = (provider, path, rest = {}) => assert.throws(() => own({provider, ...rest}), at(path));

test('another provider is an address; its name is the host', () => {
  assert.deepEqual(own({provider: {baseUrl: ' https://api.deepseek.com/ \n'}}).provider, {baseUrl: 'https://api.deepseek.com', name: 'api.deepseek.com'});
  assert.deepEqual(own({provider: {baseUrl: 'https://openrouter.ai/api/v1', name: 'OpenRouter'}}).provider, {baseUrl: 'https://openrouter.ai/api/v1', name: 'OpenRouter'});
  assert.equal(own({provider: {baseUrl: 'http://localhost:8080/v1//'}}).provider.baseUrl, 'http://localhost:8080/v1');
  assert.ok(!('provider' in own({})));
  // What was stored is read again as it is.
  const {provider} = own({provider: {baseUrl: 'https://x.example/', models: [{id: 'm'}]}});
  assert.deepEqual(own({provider}).provider, provider);
});

test('an address that is none, or that holds a secret, is refused', () => {
  for (const baseUrl of [undefined, 5, '', 'deepseek', 'ftp://x.example', 'https://user:pass@x.example', 'https://x.example/v1?key=1', 'https://x.example/#a']) refuses({baseUrl}, '/provider/baseUrl');
  refuses({baseUrl: 'https://x.example', key: 'k'}, '/provider/key');
  refuses('https://x.example', '/provider');
});

test('the models of a provider can be described', () => {
  const models = [{id: 'a', window: 1000, efforts: ['low', 'high'], images: true}, {id: 'b'}], baseUrl = 'https://x.example';
  assert.deepEqual(own({provider: {baseUrl, models}}).provider.models, models);
  refuses({baseUrl, models: [{id: ''}]}, '/provider/models/0/id');
  refuses({baseUrl, models: [{id: 'a'}, {id: 'a'}]}, '/provider/models/1/id');
  for (const window of [0, 1.5, '1M']) refuses({baseUrl, models: [{id: 'a', window}]}, '/provider/models/0/window');
  refuses({baseUrl, models: [{id: 'a', efforts: ['']}]}, '/provider/models/0/efforts/0');
  refuses({baseUrl, models: [{id: 'a', images: 1}]}, '/provider/models/0/images');
});

test('only the APP that holds the account names the provider', () => {
  refuses({baseUrl: 'https://x.example'}, '/provider', {account: {lease: 'L'}});
  rejects({provider: {baseUrl: 'https://x.example'}}, '/provider');
});
