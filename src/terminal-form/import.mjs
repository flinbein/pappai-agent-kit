// The page that brings a session of another APP here: from which APP, which session, what goes over and what stays behind.
import { theme } from '@flinbein/pappai-tui/ui';

const LOST = {instructions: 'its instructions', reasoning: 'the reasoning of the model', images: 'images', attachments: 'the files that were attached to it'};
const LEVELS = {
  full: {name: 'Everything', text: 'Everything goes over: the messages, the actions with their results, and the reasoning of the model.'},
  history: {name: 'Only the history', text: 'The history goes over: the messages and the actions with their results.'},
};
/** With these a lower level would be refused too. */
const HOPELESS = /busy|in_use|not_found|lease|permission|unavailable|unconfigured|login|timeout|closed|stopped/;
const count = (n, what) => `${n.toLocaleString('en-US')} ${what}${n === 1 ? '' : 's'}`;
const sizeOf = bytes => bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;

/**
 * @param {object} options
 * @param {{title: string}} options.form
 * @param {object} options.api of source.mjs, through the socket
 * @param {{clean: Function, titleOf: Function, ago: Function}} options.text
 * @param {() => object} options.shell
 * @param {() => {works: boolean, problem?: string}} options.lends what the call lends
 * @param {() => string | null} options.model with which a new session begins
 * @param {{field: Function, value(): Promise<string>, reset(): void}} options.folder
 * @param {(key?: string) => void} options.redraw
 * @param {(session: string, warnings: string[]) => Promise<void>} options.onImported
 */
export function createImportPage({form, api, text: {clean, titleOf, ago}, shell, lends, model, folder, redraw, onImported, searchMs}) {
  let apps = null, appsError = null, node = null, list = null, selected = null, told = null, level = null, instructions = '', working = false, asked = 0, looking = false, searching;
  const show = key => { if (shell().page === 'import') redraw(key); };

  async function readApps() {
    if (looking) return;
    looking = true;
    try { apps = await api.sources(); appsError = null; } catch (e) { apps = []; appsError = e.message; } finally { looking = false; }
    show(shell().ui.focused()?.key.startsWith('nav:') ? undefined : apps.length ? 'from' : 'from:again');
  }
  async function readSessions({more = false} = {}) {
    const n = ++asked, mine = list;
    try {
      const {sessions, cursor} = await api.sourceSessions({node, ...(mine.search ? {search: mine.search} : {}), ...(more ? {cursor: mine.cursor} : {})});
      if (n !== asked) return;
      Object.assign(mine, {sessions: more ? [...mine.sessions, ...sessions] : sessions, cursor, error: null});
    } catch (e) { if (n !== asked) return; mine.error = e.message; mine.sessions ??= []; }
    if (!mine.sessions.some(s => s.session === selected)) { selected = null; told = null; }
    show();
  }
  function from(id) {
    node = id; selected = null; told = null;
    list = {sessions: null, cursor: undefined, search: '', error: null};
    asked++;
    if (!apps.find(a => a.node === id).problem) void readSessions();
    show('from');
  }
  async function choose(session) {
    const mine = told = {};
    selected = session; level = null;
    show(`from:${session}`);
    try { mine.what = await api.sourceSession({node, session}); } catch (e) { mine.error = e.message; }
    if (told !== mine) return;
    level = mine.what?.levels[0]?.level ?? null;
    show(mine.what ? `from:${session}` : 'from:retry');
  }

  function forget() { selected = null; told = null; }

  async function bring() {
    if (working) return;
    working = true;
    // The person may look at another session meanwhile.
    const mine = told, {levels} = mine.what, what = {node, session: selected, ...(instructions.trim() ? {instructions} : {})}, first = level;
    try {
      const cwd = await folder.value();
      for (let at = levels.findIndex(l => l.level === first); ;) {
        try {
          const {session, warnings = []} = await shell().busy('Importing…', api.importSession({...what, format: levels[at].format, cwd}));
          if (told === mine) forget();
          instructions = '';
          folder.reset();
          await onImported(session, warnings);
          return;
        } catch (e) {
          const next = levels[at + 1];
          if (e.data?.path === '/cwd') { shell().note(e.message, 'err'); shell().ui.setError('folder:import', e.message); shell().ui.focusKey('folder:import'); return; }
          if (!next || HOPELESS.test(e.code ?? '') || await shell().ask(`${clean(e.message)}\n\n${LEVELS[next.level].name} can still go over. Then ${staysBehind(next)} stays behind.`, [{label: 'Cancel', value: false}, {label: `Import ${LEVELS[next.level].name.toLowerCase()}`, value: true}]) !== true) {
            shell().note(e.message, 'err');
            return;
          }
          at++;
        }
      }
    } finally { working = false; }
  }

  const staysBehind = ({loses}) => loses.map(l => LOST[l] ?? clean(l)).join(', ');

  function render(ui, page) {
    const {works, problem} = lends();
    if (!works) {
      ui.callout(page, 'warn', problem ? `What you lent to this call is not enough. ${problem}.` : 'Sessions of other APPs are read with your permissions, and the session works with them here. Open this method again and choose “Run with your permissions”.');
      return;
    }
    if (!apps) { ui.text(page, 'Looking for other agents…'); void readApps(); return; }
    if (appsError) ui.callout(page, 'err', appsError);
    else if (!apps.length) ui.text(page, 'No other agent is seen with your permissions.', {marginBottom: 1});
    if (!apps.length) { ui.button(page, {key: 'from:again', label: 'Look again', onPress: () => { apps = null; show(); }}); return; }
    ui.dropdown(page, {key: 'from', label: 'From', value: node, placeholder: 'Choose an APP', options: apps.map(a => ({name: clean(a.name ?? '') || a.node, value: a.node, description: a.problem ?? [a.agent, a.service].filter(Boolean).map(clean).join(' · ')})), onChange: from});
    if (!node) return;
    const app = apps.find(a => a.node === node);
    if (app.problem) { ui.callout(page, 'warn', `${app.problem}.`); return; }
    if (!list.sessions) { ui.text(page, 'Reading the sessions…'); return; }
    if (list.error) { ui.callout(page, 'err', list.error); ui.button(page, {key: 'from:list', label: 'Try again', marginBottom: 1, onPress: () => void readSessions()}); }
    if (!list.sessions.length && !list.search) { if (!list.error) ui.text(page, 'It has no sessions that you may read.'); return; }
    ui.input(page, {key: 'from:search', label: 'Search', value: list.search, onInput: v => { list.search = v.trim(); clearTimeout(searching); searching = setTimeout(readSessions, searchMs); }});
    if (!list.sessions.length) ui.text(page, 'Nothing is found.');
    const now = Date.now();
    for (const s of list.sessions) {
      ui.card(page, {key: `from:${s.session}`, title: titleOf(s), lines: [ago(s.updatedAt, now)], selected: s.session === selected, ...(s.turn?.state === 'working' ? {badge: {text: 'working'}} : {}), onPress: () => void choose(s.session)});
      if (s.session === selected) details(ui, page);
    }
    if (list.cursor) ui.button(page, {key: 'from:more', label: 'More', onPress: () => void readSessions({more: true})});
  }

  function details(ui, page) {
    const {what, error} = told;
    if (error) { ui.callout(page, 'err', error); ui.button(page, {key: 'from:retry', label: 'Try again', marginBottom: 1, onPress: () => void choose(selected)}); return; }
    if (!what) { ui.text(page, 'Looking at what it has…', {marginBottom: 1}); return; }
    const now = what.levels.find(l => l.level === level);
    if (!now) { ui.callout(page, 'err', 'This APP takes nothing of what the other one gives.'); return; }
    if (what.away) ui.callout(page, 'warn', `The history goes to another provider: ${clean(what.to ?? form.title)}. It holds what the agent has read and what its tools answered.`);
    if (what.levels.length > 1) ui.dropdown(page, {key: 'from:level', label: 'What goes over', value: level, options: what.levels.map(l => ({name: LEVELS[l.level].name, value: l.level, description: LEVELS[l.level].text})), onChange: v => { level = v; show('from:level'); }});
    const line = (content, options) => ui.text(page, content, {wrapMode: 'word', ...options});
    line(LEVELS[level].text);
    if (now.loses.length) line(`Stays behind: ${staysBehind(now)}.`, {fg: theme.warn});
    line([count(now.messages, 'message') + ', ' + count(now.actions, 'action'), sizeOf(now.bytes), ...(what.tokens ? [`about ${what.tokens.toLocaleString('en-US')} tokens${what.window ? ` of ${what.window.toLocaleString('en-US')} that its model holds` : ''}`] : [])].join(' · '), {fg: theme.dim});
    line(`Goes on with ${form.title}, ${model() ? `the model ${clean(model())}` : 'the default model'}${what.to ? `, at ${clean(what.to)}` : ''}, and with your permissions while a window is open. The session itself stays where it is.`, {fg: theme.dim, marginBottom: 1});
    folder.field(ui, page);
    ui.textarea(page, {key: 'from:instructions', label: 'Instructions', hint: 'Optional: what the agent should always keep to here.', value: instructions, onInput: v => { instructions = v; }});
    ui.button(page, {key: 'from:import', label: 'Import', kind: 'primary', marginBottom: 1, onPress: () => void bring()});
  }

  return {page: {id: 'import', title: 'Import', hint: 'Go on with a session of another APP', saves: false, render}, 
    /** This APP has another account: what was said about a session may be wrong. */
    forget, stop: () => clearTimeout(searching)};
}
