// The form of a terminal method: the sessions of the APP, a new one, and the pages about the APP itself. A session that the user
// chose is opened by run().
import { openShell } from '@flinbein/pappai-tui/shell';
import { createCenterPages } from './center.mjs';
import { createImportPage } from './import.mjs';

// Titles and names are not trusted to be one clean line.
const clean = text => text.replace(/[\0-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 200);
const titleOf = s => clean(s.title || s.preview || '') || 'Untitled';
const leaseName = ({id, name}) => `“${clean(name ?? '') || id}”`;
function ago(time, now) {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} days ago`;
}

/**
 * @param {import('@opentui/core').CliRenderer} renderer
 * @param {object} options
 * @param {{title: string, self: string, lent: null | {problem?: string}}} options.form lent: whether the call lends anything, and what it lacks
 * @param {Record<string, Function>} options.api of visit.mjs and center.mjs, through the socket
 * @param {(window: object) => Promise<void>} options.run runs the program while the form is away
 */
export function openForm(renderer, {form, api, run, onExit, searchMs = 250, waitMs = 1000, pollMs}) {
  // An APP that becomes a profile needs more of the lease.
  let {lent} = form, lends = lent !== null && !lent.problem;
  const list = {sessions: null, cursor: undefined, search: '', error: null, asked: 0}, folders = new Map();
  let selected = null, leases = null, leasesError = null, lease = null, instructions = '', opening = false, searching;

  // ---- Folders

  /** The folder of a session, or of a new one for a lease. A value that was typed stays. */
  const folderOf = key => folders.get(key) ?? folders.set(key, {value: '', typed: false, ready: null, ask: 0}).get(key);
  function fill(key, ask) {
    const f = folderOf(key), n = ++f.ask;
    if (f.typed) return;
    f.ready = api.folder(ask).then(({cwd}) => cwd, () => ask.cwd ?? '/tmp').then(cwd => {
      if (f.typed || n !== f.ask) return;
      f.value = cwd;
      center.redraw();
    });
  }
  const folderField = (ui, parent, key) => {
    const f = folderOf(key);
    ui.lookup(parent, {key: `folder:${key}`, label: 'Folder', value: f.value, placeholder: 'Looking for it…', onInput: v => { f.value = v; f.typed = true; }, browse: () => center.browseFolders(() => key === 'new' && !lends ? lease : null)(f.value)});
  };

  // ---- Requests

  /** A page that had nothing to choose has the focus in the navigation; it goes to what has come. */
  const arrive = key => center.redraw(shell.ui.ring.some(e => !e.key.startsWith('nav:')) ? undefined : key);

  async function load({more = false} = {}) {
    const n = ++list.asked;
    try {
      const {sessions, cursor} = await api.list({...(list.search ? {search: list.search} : {}), ...(more ? {cursor: list.cursor} : {})});
      if (n !== list.asked) return;
      Object.assign(list, {sessions: more ? [...list.sessions, ...sessions] : sessions, cursor, error: null});
    } catch (e) { if (n !== list.asked) return; list.error = e.message; list.sessions ??= []; if (center.works()) void center.read(); }
    if (!list.sessions.some(s => s.session === selected)) selected = null;
    arrive(shell.page === 'sessions' && list.sessions.length ? `session:${list.sessions[0].session}` : '');
  }

  async function loadLeases() {
    try { leases = await api.leases(); leasesError = null; } catch (e) { leases = []; leasesError = e.message; }
    const usable = leases.filter(l => !l.problem);
    if (lease === null && usable.length === 1) choose(usable[0].id);
    arrive('');
  }
  function choose(id) {
    lease = id;
    if (!leases.find(l => l.id === id).problem) fill('new', {lease: id});
  }

  /** Some sessions open only between turns. Returns the window, or undefined when the user gave up. */
  async function openFree(session, ask) {
    const busy = e => e.code === 'agent.busy' && e.data?.turn;
    try { return await shell.busy('Opening…', ask()); } catch (e) { if (session === undefined || !busy(e)) throw e; }
    const how = await shell.ask('The agent is working in this session. It opens here when the turn has ended.', [{label: 'Cancel', value: null}, {label: 'Wait', value: 'wait'}, {label: 'Interrupt the turn', value: 'interrupt', kind: 'danger'}]);
    if (!how) return undefined;
    let answered = false;
    if (how === 'interrupt') await shell.busy('Interrupting…', api.interrupt({session}));
    void shell.ask('Waiting for the end of the turn…', [{label: 'Stop waiting', value: null}]).then(() => { answered = true; });
    try {
      while (!answered) {
        try { return await ask(); } catch (e) { if (!busy(e)) throw e; }
        await new Promise(r => setTimeout(r, waitMs));
      }
      return undefined;
    } finally { if (!answered) shell.ui.overlay?.dismiss(); }
  }

  /** Opens a session, waits for the end of the program and shows the list as it is then. */
  async function open(key, what) {
    if (opening) return;
    opening = true;
    let window, opened = false;
    try {
      const ask = async () => {
        // Only a session that works with a lease of its own has no field for the folder.
        if (!folders.has(key)) return api.open(what());
        await folderOf(key).ready;
        return api.open({...what(), cwd: folderOf(key).value.trim()});
      };
      window = await openFree(what().session, ask);
      if (!window) return;
      opened = true;
      if (window.warnings.length) await shell.ask(window.warnings.map(clean).join('\n\n'), [{label: 'Continue', value: true}]);
      await run(window);
    } catch (e) {
      const field = `folder:${key}`;
      shell.note(e.message, 'err');
      if (e.data?.path === '/cwd') { shell.ui.setError(field, e.message); shell.ui.focusKey(field); }
    } finally {
      await window?.close().catch(() => {});
      opening = false;
    }
    if (!opened) return;
    if (key === 'new') { instructions = ''; folders.delete('new'); if (lends) fill('new', {}); else if (lease) choose(lease); }
    else folders.delete(key);
    await load();
    // A new session is the last used one.
    const used = key === 'new' && !list.error ? list.sessions[0] : list.sessions.find(s => s.session === key);
    if (used) select(used); else if (shell.page !== 'sessions') shell.go('sessions', '');
  }

  async function remove(s) {
    if (await shell.ask(`Delete “${titleOf(s)}” with its history? It cannot be brought back.`, [{label: 'Keep it', value: false}, {label: 'Delete', value: true, kind: 'danger'}]) !== true) return;
    try { await shell.busy('Deleting…', api.remove({session: s.session})); } catch (e) { shell.note(e.message, 'err'); return; }
    folders.delete(s.session);
    await load();
    shell.note('Deleted.');
  }

  // ---- Pages

  function select(s) {
    selected = s.session;
    if (!s.lease && lends && !folders.has(s.session)) fill(s.session, s.cwd ? {cwd: s.cwd} : {});
    const key = `${s.lease || lends ? 'open' : 'session'}:${s.session}`;
    if (shell.page === 'sessions') shell.refresh(key); else shell.go('sessions', key);
  }

  /** What is wrong with the account; true when nothing can be done here. */
  function trouble(ui, page) {
    const {trouble: t} = center;
    if (!t) return false;
    ui.callout(page, 'warn', t.text);
    ui.button(page, {key: 'toAccount', label: 'Go to Account', kind: 'primary', marginBottom: 1, onPress: () => shell.go('account')});
    return t.blocks;
  }

  function sessionsPage(ui, page) {
    if (list.sessions === null) { ui.text(page, 'Reading the sessions…'); return; }
    const blocked = trouble(ui, page);
    if (blocked && !list.sessions.length && !list.search) return;
    if (list.error) { ui.callout(page, 'err', list.error); ui.button(page, {key: 'retry', label: 'Try again', marginBottom: 1, onPress: () => load()}); }
    if (!list.sessions.length && !list.search) {
      if (list.error) return;
      ui.text(page, 'There are no sessions yet.', {marginBottom: 1});
      const row = ui.row(page);
      ui.button(row, {key: 'first', label: 'New session', kind: 'primary', onPress: () => shell.go('new')});
      ui.button(row, {key: 'import', label: 'Import a session', onPress: () => shell.go('import')});
      return;
    }
    ui.input(page, {key: 'search', label: 'Search', value: list.search, onInput: v => { list.search = v.trim(); clearTimeout(searching); searching = setTimeout(load, searchMs); }});
    if (!list.sessions.length) ui.text(page, 'Nothing is found.');
    const now = Date.now();
    for (const s of list.sessions) {
      const works = s.lease ? `lease ${leaseName(s.lease)}${s.lease.lessorName ? ` of ${clean(s.lease.lessorName)}` : ''}` : 'no lease of its own';
      ui.card(page, {key: `session:${s.session}`, title: titleOf(s), lines: [[ago(s.updatedAt, now), works, ...(s.cwd ? [clean(s.cwd)] : [])].join(' · ')], selected: s.session === selected,
        ...(s.turn?.state === 'working' ? {badge: {text: 'working'}} : {}), onPress: () => select(s)});
      if (s.session === selected) details(ui, page, s);
    }
    const row = ui.row(page);
    if (list.cursor) ui.button(row, {key: 'more', label: 'More', onPress: () => load({more: true})});
    ui.button(row, {key: 'import', label: 'Import a session', onPress: () => shell.go('import')});
  }

  function details(ui, page, s) {
    const id = s.session;
    let ready = true;
    if (center.trouble?.blocks) ready = false;
    else if (s.lease) ui.callout(page, 'warn', `The agent works with the lease ${leaseName(s.lease)}${s.lease.lessorName ? ` of ${clean(s.lease.lessorName)}` : ''}, not with your permissions.`);
    else if (lends) folderField(ui, page, id);
    else {
      ready = false;
      ui.callout(page, 'warn', lent ? `This session has no lease of its own, and what you lent is not enough. ${lent.problem}.` : 'This session has no lease of its own. To open it, start this method with your permissions.');
    }
    const row = ui.row(page, {marginBottom: 1});
    if (ready) ui.button(row, {key: `open:${id}`, label: 'Open', kind: 'primary', onPress: () => void open(id, () => ({session: id}))});
    ui.button(row, {key: `delete:${id}`, label: 'Delete', kind: 'danger', onPress: () => void remove(s)});
  }

  function newPage(ui, page) {
    if (trouble(ui, page)) return;
    if (lends) ui.callout(page, 'info', 'The agent works with your permissions while this window is open. Later the session opens again the same way.');
    else if (lent) { ui.callout(page, 'err', `What you lent to this call is not enough. ${lent.problem}.`); return; }
    else if (leases === null) { ui.text(page, 'Reading the leases…'); return; }
    else if (!leases.length) { ui.callout(page, leasesError ? 'err' : 'warn', leasesError ?? 'You have given this APP no lease. Start this method with your permissions, or create a lease for it.'); return; }
    else {
      ui.dropdown(page, {key: 'lease', label: 'Lease', value: lease, placeholder: 'Choose a lease', options: leases.map(l => ({name: clean(l.name ?? '') || l.id, value: l.id, description: l.problem ?? l.id})), onChange: v => { choose(v); shell.refresh('lease'); }});
      ui.callout(page, 'warn', 'The session keeps this lease for good: closing the lease deletes the session. To work with your own permissions instead, start this method with them.');
      const {problem} = leases.find(l => l.id === lease) ?? {problem: null};
      if (problem) ui.callout(page, 'err', `This lease does not fit. ${problem}.`);
      if (problem !== undefined) return;
    }
    folderField(ui, page, 'new');
    ui.textarea(page, {key: 'instructions', label: 'Instructions', hint: 'Optional: what the agent should always keep to in this session.', value: instructions, onInput: v => { instructions = v; }});
    ui.button(page, {key: 'start', label: 'Start', kind: 'primary', onPress: () => void open('new', () => ({...(lends ? {} : {lease}), ...(instructions.trim() ? {instructions} : {})}))});
  }

  const center = createCenterPages({form, api, run, clean, shell: () => shell, ...(pollMs ? {pollMs} : {}), onState({account, first}) {
    if (JSON.stringify(center.lent) !== JSON.stringify(lent)) {
      lent = center.lent; lends = lent !== null && !lent.problem;
      if (lends && !folders.has('new')) { fill('new', {}); fill('import', {}); }
    }
    if (first && !center.works() && shell.page === 'sessions') shell.go('account');
    // Another account has other sessions and may need more of a lease.
    if (account && !first) { importing.forget(); list.sessions = null; void load(); if (!lent) void loadLeases(); }
  }});

  const importing = createImportPage({form, api, text: {clean, titleOf, ago}, shell: () => shell, searchMs, redraw: key => center.redraw(key), model: () => center.model,
    lends: () => ({works: lends, ...(lent?.problem ? {problem: lent.problem} : {})}),
    folder: {field: (ui, page) => folderField(ui, page, 'import'), value: async () => { await folderOf('import').ready; return folderOf('import').value.trim(); }, reset: () => { folders.delete('import'); fill('import', {}); }},
    async onImported(session, warnings) {
      if (warnings.length) await shell.ask(warnings.map(clean).join('\n\n'), [{label: 'Continue', value: true}]);
      list.search = '';
      await load();
      const made = list.sessions.find(s => s.session === session);
      if (made) select(made); else shell.go('sessions', '');
      shell.note('Imported. Open it to go on.');
    }});

  const shell = openShell(renderer, {
    title: [form.title, 'terminal'],
    pages: [
      {id: 'sessions', title: 'Sessions', hint: 'Go on with a session', saves: false, render: sessionsPage},
      {id: 'new', title: 'New session', hint: 'Start from nothing', saves: false, render: newPage},
      importing.page,
      ...center.pages,
    ],
    isDirty: () => center.dirty, onSave: center.save, onDiscard: center.discard,
    onExit,
  });
  renderer.on('destroy', () => { center.stop(); importing.stop(); });
  void center.read();
  void load();
  if (lends) { fill('new', {}); fill('import', {}); } else if (!lent) void loadLeases();
  return shell;
}
