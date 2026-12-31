// The configuration of an agent APP, the same for every provider: account, MCP connections, defaults of a session, limits.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MethodError } from './runtime.mjs';

const isObject = v => typeof v === 'object' && v !== null && !Array.isArray(v);
const UNITS = {'': 1, B: 1, KB: 1e3, MB: 1e6, GB: 1e9};

/** Bytes of 1000 or "200MB"; null when it is not a size. */
export function parseSize(value) {
  if (Number.isSafeInteger(value) && value > 0) return value;
  const m = typeof value === 'string' && /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i.exec(value.trim());
  const bytes = m ? Math.round(Number(m[1]) * UNITS[(m[2] ?? '').toUpperCase()]) : 0;
  return bytes > 0 ? bytes : null;
}

function checker(code, base) {
  const fail = (path, message) => { const p = base + path; throw new MethodError(code, `${p || 'The configuration'}: ${message}`, {path: p}); };
  const fields = (value, path, allowed) => {
    if (!isObject(value)) fail(path, 'expected an object');
    for (const k of Object.keys(value)) if (!allowed.includes(k)) fail(`${path}/${k}`, 'unknown field');
    return value;
  };
  const text = (value, path) => { if (typeof value !== 'string' || !value || value.includes('\0')) fail(path, 'expected a non-empty string'); };
  const flag = (value, path) => { if (typeof value !== 'boolean') fail(path, 'expected true or false'); };
  const absolute = (value, path) => { text(value, path); if (!value.startsWith('/')) fail(path, 'expected an absolute path'); };
  const list = (value, path, item) => { if (!Array.isArray(value)) fail(path, 'expected a list'); value.forEach((v, i) => item(v, `${path}/${i}`)); };
  return {fail, fields, text, flag, absolute, list};
}

const SETTINGS = ['model', 'effort', 'instructions', 'cwd', 'project', 'skills'];
function checkSettings(c, value, path, extra = []) {
  c.fields(value, path, [...SETTINGS, ...extra]);
  for (const k of ['model', 'effort', 'instructions']) if (value[k] !== undefined) c.text(value[k], `${path}/${k}`);
  if (value.cwd !== undefined) c.absolute(value.cwd, `${path}/cwd`);
  if (value.project !== undefined) for (const [k, v] of Object.entries(c.fields(value.project, `${path}/project`, ['instructions', 'skills']))) c.flag(v, `${path}/project/${k}`);
  if (value.skills !== undefined) c.list(value.skills, `${path}/skills`, c.absolute);
}

/** The address of a provider without a slash at its end. It may be a server on the local network, so http is allowed. */
function checkProvider(c, value) {
  const {baseUrl, name, models} = c.fields(value, '/provider', ['baseUrl', 'name', 'models']);
  const address = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '', url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !/^https?:$/.test(url.protocol)) c.fail('/provider/baseUrl', 'expected an address such as "https://api.example.com/v1"');
  // It is shown to everybody who may read the state of the APP.
  if (url.username || url.password || /[?#]/.test(address)) c.fail('/provider/baseUrl', 'expected an address without a password, a query or a fragment; the key belongs to an account');
  if (name !== undefined) c.text(name, '/provider/name');
  const ids = new Set();
  if (models !== undefined) c.list(models, '/provider/models', (m, path) => {
    c.fields(m, path, ['id', 'window', 'efforts', 'images']);
    c.text(m.id, `${path}/id`);
    if (ids.has(m.id)) c.fail(`${path}/id`, 'this model is already listed');
    ids.add(m.id);
    if (m.window !== undefined && !(Number.isSafeInteger(m.window) && m.window > 0)) c.fail(`${path}/window`, 'expected a whole number of tokens above 0');
    if (m.efforts !== undefined) c.list(m.efforts, `${path}/efforts`, c.text);
    if (m.images !== undefined) c.flag(m.images, `${path}/images`);
  });
  return {baseUrl: address, name: name ?? url.host, ...(models ? {models} : {})};
}

/**
 * Returns the configuration with its defaults, or throws invalid_config with the path of the wrong field.
 * @param {{imagegen?: boolean, provider?: boolean}} [able] imagegen: the APP can draw, so there is a switch for it; provider: it can work with another provider
 */
export function validateConfig(value, {imagegen: draws = false, provider: other = false} = {}) {
  const c = checker('invalid_config', '');
  c.fields(value, '', ['account', 'mcp', 'pappai', ...(draws ? ['imagegen'] : []), ...(other ? ['provider'] : []), 'defaults', 'limits']);
  const {account, mcp = [], pappai = true, imagegen = true, defaults = {}, limits, provider} = value;
  const profile = isObject(account);
  if (profile) c.text(c.fields(account, '/account', ['lease']).lease, '/account/lease');
  else if (account !== undefined && account !== 'self') c.fail('/account', 'expected "self" or {"lease": "LEASE_ID"}');
  if (provider !== undefined && profile) c.fail('/provider', 'only the APP that holds the account names its provider');
  const own = provider !== undefined ? checkProvider(c, provider) : null;
  const nodes = new Set();
  c.list(mcp, '/mcp', (entry, path) => {
    c.fields(entry, path, ['node', 'tools']);
    c.text(entry.node, `${path}/node`);
    if (nodes.has(entry.node)) c.fail(`${path}/node`, 'this connection is already listed');
    nodes.add(entry.node);
    if (entry.tools === undefined) return;
    c.fields(entry.tools, `${path}/tools`, ['readOnly', 'allow', 'deny']);
    if (entry.tools.readOnly !== undefined) c.flag(entry.tools.readOnly, `${path}/tools/readOnly`);
    for (const k of ['allow', 'deny']) if (entry.tools[k] !== undefined) c.list(entry.tools[k], `${path}/tools/${k}`, c.text);
  });
  c.flag(pappai, '/pappai');
  if (draws) c.flag(imagegen, '/imagegen');
  checkSettings(c, defaults, '/defaults', ['strict']);
  if (defaults.strict !== undefined) c.flag(defaults.strict, '/defaults/strict');
  if (limits !== undefined) {
    if (profile) c.fail('/limits', 'only the APP that holds the account sets limits');
    c.fields(limits, '/limits', ['maxSessionSize', 'maxActiveTurns', 'unboundDays']);
    if (limits.maxSessionSize !== undefined && parseSize(limits.maxSessionSize) === null) c.fail('/limits/maxSessionSize', 'expected a size such as "200MB"');
    for (const k of ['maxActiveTurns', 'unboundDays']) if (limits[k] !== undefined && !(Number.isSafeInteger(limits[k]) && limits[k] > 0)) c.fail(`/limits/${k}`, 'expected a whole number above 0');
  }
  return {
    ...(account !== undefined ? {account} : {}), mcp, pappai, ...(draws ? {imagegen} : {}), ...(own ? {provider: own} : {}),
    defaults: {strict: false, skills: [], ...defaults, project: {instructions: true, skills: true, ...defaults.project}},
    ...(account === 'self' || limits ? {limits: {maxSessionSize: '200MB', maxActiveTurns: 4, unboundDays: 30, ...limits}} : {}),
  };
}

/** The settings of one session over the defaults of the APP. Instructions add up, every other field replaces. */
export function sessionSettings(defaults, settings = {}) {
  checkSettings(checker('invalid_input', '/settings'), settings, '');
  const instructions = [defaults.instructions, settings.instructions].filter(Boolean).join('\n\n');
  return {...defaults, ...settings, project: {...defaults.project, ...settings.project}, ...(instructions ? {instructions} : {})};
}

/** The configuration in a file of the APP: {version, config}. A clone of the APP has a home of its own and starts empty. */
export class ConfigStore {
  #file; #validate; #state; #listeners = new Set(); #queue = Promise.resolve();

  /** validate: returns a configuration with its defaults or throws; by default the one of an agent APP */
  constructor(file, {validate = validateConfig} = {}) {
    this.#file = file;
    this.#validate = validate;
    this.#state = {version: 0, config: validate({})};
    let text;
    try { text = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    try {
      const {version, config} = JSON.parse(text);
      this.#state = {version, config: validate(config)};
    } catch (e) { throw new Error(`${file} is damaged: ${e.message}`); }
  }

  get() { return this.#state; }
  /** The configuration with its defaults, or an error; nothing is stored. */
  validate(config) { return this.#validate(config); }
  onChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }

  /** One change at a time. A config function gets the current configuration and returns the next one. */
  set({config, baseVersion}) {
    const run = this.#queue.then(() => {
      const {version} = this.#state;
      if (baseVersion !== undefined && baseVersion !== version) throw new MethodError('version_conflict', `The configuration is at version ${version}`, {version});
      const next = {version: version + 1, config: this.#validate(typeof config === 'function' ? config(this.#state.config) : config)};
      mkdirSync(dirname(this.#file), {recursive: true, mode: 0o700});
      writeFileSync(`${this.#file}.new`, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
      renameSync(`${this.#file}.new`, this.#file);
      this.#state = next;
      for (const listener of this.#listeners) listener(next.config);
      return {version: next.version};
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}
