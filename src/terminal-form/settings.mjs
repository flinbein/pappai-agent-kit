// What the pages change and Save stores: the configuration as flat fields of text, so that a change of somebody else can be
// taken in field by field while the user is typing.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lines = text => text.split('\n').map(l => l.trim()).filter(Boolean);
const number = text => /^\d+$/.test(text) ? Number(text) : text;

/** The fields of a configuration as agent.config.get gives it. */
export function toFields({mcp = [], pappai = true, imagegen, defaults: d = {}, limits: l = {}}) {
  return {
    mcp, pappai, ...(imagegen === undefined ? {} : {imagegen}),
    model: d.model ?? '', effort: d.effort ?? '', instructions: d.instructions ?? '', cwd: d.cwd ?? '', skills: (d.skills ?? []).join('\n'), strict: d.strict ?? false,
    projectInstructions: d.project?.instructions ?? true, projectSkills: d.project?.skills ?? true,
    maxSessionSize: String(l.maxSessionSize ?? ''), maxActiveTurns: String(l.maxActiveTurns ?? ''), unboundDays: String(l.unboundDays ?? ''),
  };
}

/** The configuration with the fields in it. Empty text is a default; only the APP with the account has limits. */
export function toConfig(config, f) {
  const text = Object.fromEntries(['model', 'effort', 'instructions', 'cwd'].flatMap(k => f[k].trim() ? [[k, k === 'instructions' ? f[k] : f[k].trim()]] : []));
  const limits = Object.fromEntries([['maxSessionSize', f.maxSessionSize.trim()], ...['maxActiveTurns', 'unboundDays'].map(k => [k, number(f[k].trim())])].filter(([, v]) => v !== ''));
  return {
    ...(config.account === undefined ? {} : {account: config.account}), mcp: f.mcp, pappai: f.pappai, ...(f.imagegen === undefined ? {} : {imagegen: f.imagegen}), ...(config.provider ? {provider: config.provider} : {}),
    defaults: {...text, skills: lines(f.skills), strict: f.strict, project: {instructions: f.projectInstructions, skills: f.projectSkills}},
    // Before the first sign-in they are only kept.
    ...(config.account === 'self' ? {limits} : config.account === undefined && config.limits ? {limits: config.limits} : {}),
  };
}

const LIMITS = ['maxSessionSize', 'maxActiveTurns', 'unboundDays'];
export class Draft {
  constructor(config) { this.saved = toFields(config); this.fields = structuredClone(this.saved); }
  get dirty() { return !same(this.saved, this.fields); }
  /** Takes in a newer configuration; what the user changed stays. Returns whether somebody else changed the same. */
  rebase(config) {
    const next = toFields(config);
    let clash = false;
    for (const k of Object.keys(next)) {
      const touched = !same(this.fields[k], this.saved[k]);
      const gone = LIMITS.includes(k) && config.account !== 'self';
      if (touched && !gone && !same(next[k], this.saved[k]) && !same(next[k], this.fields[k])) clash = true;
      // Without an account of its own the APP has no limits to edit.
      if (!touched || gone) this.fields[k] = structuredClone(next[k]);
    }
    this.saved = next;
    return clash;
  }
  discard() { this.fields = structuredClone(this.saved); }
}

// ---- The tools of a connection

const plain = names => Array.isArray(names) && names.every(n => !n.includes('*'));
export function toolMode(tools) {
  if (!tools || !Object.keys(tools).length) return 'all';
  const {readOnly, allow, deny} = tools;
  if (readOnly === true && !allow && !deny) return 'readOnly';
  return !readOnly && plain(allow) && !deny ? 'selected' : 'custom';
}

/** The page and the field that a path of an error of the configuration names. */
export function placeOf(path = '') {
  const [, top, name, sub] = path.split('/');
  if (top === 'mcp') return ['connections', undefined];
  if (top === 'limits') return ['limits', `limit:${name}`];
  if (top === 'defaults') return ['settings', name === 'project' ? `set:project${sub === 'skills' ? 'Skills' : 'Instructions'}` : `set:${name}`];
  return top === 'pappai' || top === 'imagegen' ? ['settings', `set:${top}`] : null;
}
