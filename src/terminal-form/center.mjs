// The pages about the APP itself: its account, connections, settings and limits. Work with the account is done at once;
// the rest is a draft until Save.
import { theme } from '@flinbein/pappai-tui/ui';
import { Draft, placeOf, toConfig, toolMode } from './settings.mjs';

const ICONS = {team: '▣', user: '◉', app: '◆'};
const FEW = 10; // tools that need no search
const TOOLS = [
  {name: 'All tools', value: 'all', hint: 'Also those that the server adds later'},
  {name: 'Only read-only tools', value: 'readOnly', hint: 'Those that the server marks so. They can still read private data.'},
  {name: 'Chosen by hand', value: 'selected', hint: 'A tool that the server adds later stays off'},
];
const CUSTOM = {name: 'Rules from the configuration', value: 'custom', hint: 'The form does not edit them; another choice replaces them'};
const AWAY = {lease_missing: 'The other APP does not share its account any more.', lease_suspended: 'The other APP has suspended the sharing of its account.', main_unreachable: 'The APP with the account is stopped or does not answer.'};
const minutes = iso => Math.max(1, Math.round((Date.parse(iso) - Date.now()) / 60_000));

/** The nodes of discover as roots of a tree. */
export function treeOf(nodes) {
  const by = new Map(nodes.map(n => [n.id, {...n}])), roots = [];
  for (const n of by.values()) { const parent = by.get(n.parentId); if (parent) (parent.children ??= []).push(n); else roots.push(n); }
  return roots;
}
const parentsOf = path => path.split('/').filter(Boolean).slice(0, -1).reduce((all, name) => [...all, `${all.at(-1) === '/' ? '' : all.at(-1)}/${name}`], ['/']);
/** The options of openTree for folders: the way to `value` is open, the rest is read when it is opened. */
export async function folderTree(read, value) {
  const node = ({path, name}) => ({id: path, name, lazy: true}), load = async n => (await read(n.id)).map(node), root = node({path: '/', name: '/'});
  let at = root, last = root;
  for (const path of value?.startsWith('/') ? parentsOf(value) : ['/']) {
    at = path === '/' ? root : at.children?.find(n => n.id === path);
    if (!at) break;
    try { at.children = await load(at); last = at; } catch (e) { if (at === root) throw e; break; }
  }
  // A folder that is not there opens the way to where it would be.
  return {title: 'Choose a folder', roots: [root], load, where: n => n.id, value: last.children.find(n => n.id === value)?.id ?? last.id};
}

/**
 * @param {object} options
 * @param {{title: string, self: string}} options.form
 * @param {object} options.api of center.mjs of this package, through the socket
 * @param {(text: string) => string} options.clean
 * @param {() => object} options.shell
 * @param {(window: object) => Promise<void>} options.run  runs a program while the form is away
 * @param {(what: {account: boolean}) => void} options.onState the state was read; account: it is another account, or its state has changed
 */
export function createCenterPages({form, api, run, clean, shell: getShell, onState, pollMs = 2000}) {
  const {title} = form;
  let state = null, error = null, draft = null, nodes = null, models = null, accounts = null, shares = null, opened = null, typed = '', polling, redrawing, reading = 0, stopped = false;
  const tools = new Map(), find = new Map();
  const shell = () => getShell();
  const nameOf = id => clean(nodes?.find(n => n.id === id)?.name ?? '');
  const show = (page, key) => { if (shell().page === page) shell().refresh(key); };
  const keyOf = ({account, logins}) => [account.mode, account.lease, account.state, logins?.accounts.find(a => a.selected)?.account].join();
  const usable = s => s.logins?.accounts.filter(a => a.state === 'ok').length ?? 0;

  /** Builds the page again, but does not take away what is open over it: a list, a question, or a save. */
  function redraw(key) {
    clearTimeout(redrawing);
    if (stopped) return;
    if (shell().ui.overlay) redrawing = setTimeout(redraw, 100); else shell().refresh(key);
  }

  /** Reads the state again; what the user typed stays. */
  async function read() {
    const n = ++reading;
    let next;
    try { next = await api.state(); } catch (e) { if (n === reading && !stopped) { error = e.message; if (!state) redraw(); clearTimeout(polling); polling = setTimeout(read, pollMs * 5); } return; }
    if (n !== reading || stopped) return;
    const before = state, changed = !before || JSON.stringify(before) !== JSON.stringify(next), account = !before || keyOf(before) !== keyOf(next);
    state = next; error = null;
    if (!draft) draft = new Draft(next.config);
    else if (before.version !== next.version && draft.rebase(next.config)) shell().note('Somebody else has changed the same settings. Yours are kept: check them and save.', 'warn');
    if (account) { models = null; shares = null; }
    if (before?.signIn && !before.signIn.error && !next.signIn && next.account.mode === 'self' && next.account.state === 'ok' && (!before.logins || usable(next) > usable(before))) shell().note('Signed in.');
    clearTimeout(polling);
    // The end of a sign-in comes from the browser, and another APP may come back.
    if (waits() || state.logins?.switching) polling = setTimeout(read, pollMs); else if (!works()) polling = setTimeout(read, pollMs * 5);
    onState({account, first: !before});
    if (changed) redraw();
  }
  /** Does something with the account and reads the state again. Returns undefined when it failed; the message says why. */
  async function act(text, run) {
    let result;
    try { result = await shell().busy(text, run()) ?? {}; } catch (e) { shell().note(e.message, 'err'); await read(); return undefined; }
    await read();
    return result;
  }
  const readNodes = async () => { nodes ??= await api.nodes(); return nodes; };
  const learnNodes = () => { if (!nodes) void readNodes().then(() => { if (['account', 'connections'].includes(shell().page)) redraw(); }, () => {}); };
  async function browseApps(name, allow) {
    try { return {title: name, roots: treeOf(await shell().busy('Reading the tree…', api.nodes().then(n => nodes = n))), allow: n => n.type === 'app' && allow(n), icons: ICONS}; } catch (e) { shell().note(e.message, 'err'); return null; }
  }
  const browseFolders = lease => async value => {
    try { return await shell().busy('Reading the folders…', folderTree(path => api.folders({path, ...(lease?.() ? {lease: lease()} : {})}), value)); } catch (e) { shell().note(e.message, 'err'); return null; }
  };

  // ---- Account

  const own = () => state?.account.mode === 'self', signedIn = () => own() && state.account.state === 'ok';
  const waits = () => state?.signIn && !state.signIn.error;
  const works = () => state?.account.state === 'ok';

  function wait(ui, page) {
    if (state) return false;
    if (error) { ui.callout(page, 'err', error); ui.button(page, {key: 'state:retry', label: 'Try again', onPress: () => read()}); } else ui.text(page, 'Reading the settings…');
    return true;
  }

  function accountPage(ui, page) {
    if (wait(ui, page)) return;
    learnNodes();
    const {account: a, signIn} = state, who = [a.label, a.plan].filter(Boolean).map(clean).join(' · ');
    const from = a.mode === 'lease' ? ' with the account of another APP' : '';
    if (a.state === 'ok') ui.callout(page, 'ok', `Signed in${from}${who ? `: ${who}` : ''}`);
    else if (!a.mode) ui.callout(page, 'warn', `${title} needs an account. Sign in here, or use the account of another ${title} APP.`);
    else ui.callout(page, a.state === 'login_required' ? 'warn' : 'err', a.state === 'login_required' ? (from ? 'The other APP is not signed in: somebody has to sign in there.' : 'Not signed in.') : a.state === 'expired' ? (from ? 'The sign-in of the other APP has expired: somebody has to sign in there again.' : 'The sign-in has expired: sign in again.')
      : AWAY[a.state] ?? clean(a.hint ?? a.state));
    if (a.problem) ui.callout(page, 'warn', `A permission is missing. ${clean(a.problem)}`);
    if (signIn?.error) { ui.callout(page, 'err', clean(signIn.error)); ui.button(page, {key: 'signIn:dismiss', label: 'Dismiss', marginBottom: 1, onPress: () => void act('', () => api.cancelSignIn())}); }

    if (waits()) {
      const s = ui.section(page, 'Sign in');
      ui.text(s, '1. Open this address in a browser:', {fg: theme.dim});
      ui.text(s, signIn.url, {wrapMode: 'char', marginBottom: 1});
      ui.text(s, '2. Sign in there and enter the code:', {fg: theme.dim});
      ui.text(s, signIn.userCode, {fg: theme.accent, marginBottom: 1});
      ui.text(s, `This page notices the end by itself.${signIn.expiresAt ? ` The code works for about ${minutes(signIn.expiresAt)} min.` : ''}`, {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
      ui.button(s, {key: 'signIn:cancel', label: 'Cancel', onPress: () => void act('Cancelling…', () => api.cancelSignIn())});
    } else {
      const row = ui.row(page, {marginBottom: 1});
      if (!signedIn()) ui.button(row, {key: 'signIn', label: a.mode === 'lease' ? 'Sign in here instead' : 'Sign in', kind: a.mode === 'lease' ? 'normal' : 'primary', onPress: signInHere});
      else if (!state.logins) ui.button(row, {key: 'signOut', label: 'Sign out', kind: 'danger', onPress: signOut});
    }
    if (own() && state.logins && (signedIn() || state.logins.accounts.length)) loginsPage(ui, page);
    if (signedIn()) sharePage(ui, page);
    if (!waits()) usePage(ui, page);
  }
  const called = a => clean([a.label, a.plan].filter(Boolean).join(' · ') || a.account);
  /** The accounts of this APP, of which one is in use. */
  function loginsPage(ui, page) {
    const {accounts: mine, switching} = state.logins, s = ui.section(page, 'Accounts of this APP', 'The sessions stay with this APP and go on with the account that is in use. Its profiles use the same one.');
    if (switching) {
      const next = mine.find(a => a.account === switching.account), n = switching.turns;
      ui.callout(s, 'info', `Switching to ${next ? called(next) : 'another account'}: ${n ? `${n} running turn${n === 1 ? ' has' : 's have'} to end first` : 'this takes a moment'}. New turns wait for it.`);
      const row = ui.row(s, {marginBottom: 1});
      if (n) ui.button(row, {key: 'switch:now', label: 'Switch now', kind: 'danger', onPress: async () => {
        if (await shell().ask(`Interrupt ${n === 1 ? 'the running turn' : `the ${n} running turns`} and switch now?`, [{label: 'Cancel', value: false}, {label: 'Interrupt', value: true, kind: 'danger'}]) === true) await switchTo(switching.account, true);
      }});
      const present = mine.find(a => a.selected);
      if (present) ui.button(row, {key: 'switch:cancel', label: 'Stay', onPress: () => switchTo(present.account)});
    }
    for (const a of mine) {
      ui.text(s, `${a.selected ? '●' : '○'} ${called(a)}${a.selected ? ' — in use' : ''}${a.state === 'expired' ? ' — the sign-in has expired' : ''}`, {wrapMode: 'word', ...(a.selected ? {fg: theme.accent} : {})});
      const row = ui.row(s, {marginBottom: 1});
      if (!a.selected && a.state === 'ok' && switching?.account !== a.account) ui.button(row, {key: `select:${a.account}`, label: 'Use', onPress: () => switchTo(a.account)});
      if (!a.selected && a.state === 'expired' && !waits()) ui.button(row, {key: `again:${a.account}`, label: 'Sign in again', onPress: () => addLogin({account: a.account})});
      ui.button(row, {key: `logout:${a.account}`, label: 'Sign out', kind: 'danger', onPress: () => a.selected ? signOut(a.account) : dropLogin(a)});
    }
    if (signedIn() && !waits()) ui.button(s, {key: 'login:add', label: 'Add an account', onPress: () => addLogin({})});
  }
  async function switchTo(account, interrupt) {
    const done = await act('Switching…', () => api.selectLogin({account, ...(interrupt ? {interrupt} : {})}));
    if (done?.state === 'ok') shell().note('This account is in use now.');
  }
  async function addLogin(input) {
    const begun = await act('Opening the sign-in…', () => api.addLogin(input));
    if (begun?.window) {
      const before = state.logins?.accounts.length ?? 0;
      if (await outside({signIn: true, login: begun.account})) shell().note(input.account || (state.logins?.accounts.length ?? 0) > before ? 'Signed in.' : 'Not signed in.');
    } else if (begun && shell().page === 'account') shell().refresh('signIn:cancel');
  }
  async function dropLogin(a) {
    if (await shell().ask(`Sign out of ${called(a)}? The sessions stay.`, [{label: 'Cancel', value: false}, {label: 'Sign out', value: true, kind: 'danger'}]) !== true) return;
    if (await act('Signing out…', () => api.dropLogin({account: a.account}))) shell().note('Signed out.');
  }
  async function signInHere() {
    if (state.account.mode === 'lease' && await shell().ask('Sign in with an account of this APP? After that its sessions with the account of the other APP are no longer seen here.', [{label: 'Cancel', value: false}, {label: 'Go on', value: true}]) !== true) return;
    const result = await act('Opening the sign-in…', () => api.signIn());
    if (result?.window) return signInOutside();
    if (result?.signedIn) shell().note('This APP is signed in already and uses its own account now.');
    else if (result && shell().page === 'account') shell().refresh('signIn:cancel');
  }
  /** The program of the provider asks for the sign-in itself, on this terminal. */
  const outside = what => act('Opening the sign-in…', async () => {
    const window = await api.open(what);
    try { await run(window); } finally { await window.close(); }
  });
  async function signInOutside() {
    if (await outside({signIn: true})) shell().note(signedIn() ? 'Signed in.' : 'Not signed in.', signedIn() ? 'info' : 'warn');
  }
  async function signOut(account) {
    const others = shares?.length ? ` The ${shares.length === 1 ? 'APP' : `${shares.length} APPs`} that this account is shared with cannot work either.` : '';
    if (await shell().ask(`Sign out? No session can go on until ${account && state.logins.accounts.length > 1 ? 'another account is chosen' : 'somebody signs in again'}. The sessions stay.${others}`, [{label: 'Cancel', value: false}, {label: 'Sign out', value: true, kind: 'danger'}]) !== true) return;
    if (await act('Signing out…', () => account ? api.dropLogin({account}) : api.signOut())) shell().note('Signed out.');
  }

  function sharePage(ui, page) {
    const s = ui.section(page, 'Share with a profile', `A profile is another ${title} APP that works with this account and has settings, connections and people of its own. It sees only its own sessions.`);
    if (!shares) {
      ui.text(s, 'Reading…', {fg: theme.dim, marginBottom: 1});
      const mine = shares = [];
      void api.shares().then(found => { mine.push(...found); if (shares === mine && shell().page === 'account') redraw(); }, e => { if (shares === mine) shell().note(e.message, 'err'); });
    }
    for (const {lease, to} of shares) {
      const name = to.map(n => clean(n.name ?? '') || nameOf(n.id) || n.id).join(', '), row = ui.box(s, {flexDirection: 'row', columnGap: 2, alignItems: 'center', flexShrink: 0});
      ui.text(row, `◆ ${name}`, {flexShrink: 1, wrapMode: 'word'});
      ui.button(row, {key: `unshare:${lease}`, label: 'Stop', kind: 'danger', onPress: async () => {
        if (await shell().ask(`Stop sharing the account with ${name}? All sessions of that APP are deleted with their history.`, [{label: 'Cancel', value: false}, {label: 'Stop sharing', value: true, kind: 'danger'}]) !== true) return;
        const done = await act('Stopping…', () => api.unshare({lease}));
        shares = null; show('account', 'share');
        if (done) shell().note(`The account is no longer shared with ${name}.`);
      }});
    }
    ui.button(s, {key: 'share', label: 'Share with an APP…', onPress: async () => {
      const tree = await browseApps('Share the account with', n => n.id !== form.self && !shares?.some(x => x.to.some(t => t.id === n.id)));
      if (tree && shell().page === 'account' && !shell().ui.overlay) shell().ui.openTree({...tree, anchor: shell().ui.ring.find(e => e.key === 'share')?.el, pick: async (node, n) => {
        const done = await act('Sharing…', () => api.share({node}));
        if (!done) return;
        shares = null; show('account', 'share');
        shell().note(`Shared. Now open the terminal of ${clean(n.name)} and choose this account on its page Account.`);
      }});
    }});
  }

  function usePage(ui, page) {
    const s = ui.section(page, `Use the account of another ${title}`, 'That APP keeps the account and the sessions; this one has its own settings and connections.');
    for (const a of accounts ?? []) {
      const current = state.account.lease === a.lease;
      ui.card(s, {key: `use:${a.lease}`, title: clean(a.main.name ?? '') || a.main.id, lines: [a.state === 'ok' ? [a.label, a.plan].filter(Boolean).map(clean).join(' · ') || 'Signed in' : 'Not signed in'], selected: current, ...(current ? {badge: {text: 'in use'}} : {}), onPress: () => current ? undefined : use(a)});
    }
    if (accounts && !accounts.length) ui.callout(s, 'info', `No account is shared with this APP. Open the terminal of the ${title} APP that is signed in, and share its account with this one on the page Account.`);
    ui.button(s, {key: 'accounts', label: accounts ? 'Look again' : 'Show the accounts', onPress: async () => {
      try { accounts = await shell().busy('Looking for accounts…', api.accounts()); } catch (e) { shell().note(e.message, 'err'); return; }
      show('account', accounts.length ? `use:${accounts[0].lease}` : 'accounts');
    }});
  }
  async function use({lease, main}) {
    const name = clean(main.name ?? '') || main.id;
    if (state.account.mode && await shell().ask(`Use the account of ${name}? The sessions made so far stay with the present account and are no longer seen here.${own() ? ' Running turns end, and APPs that this account is shared with cannot work any more. The limits of this APP go back to their defaults: after a later sign-in here, sessions without a lease are deleted when they are not used for 30 days.' : ''}`, [{label: 'Cancel', value: false}, {label: 'Use it', value: true}]) !== true) return;
    if (await act('Changing the account…', () => api.use({lease}))) shell().note(`This APP works with the account of ${name}.`);
  }

  // ---- Connections

  const saveFirst = 'Save to check whether this APP may use it.';
  function connectionsPage(ui, page) {
    if (wait(ui, page)) return;
    learnNodes();
    const list = draft.fields.mcp;
    ui.text(page, 'The MCP servers whose tools the agents of this APP get. Each is an APP of its own with a permission for this one. A change counts from the next turn, also in the sessions that exist.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    list.forEach(entry => {
      const {node} = entry, found = state.mcp.find(m => m.node === node), mode = toolMode(entry.tools), id = `mcp:${node}`;
      ui.card(page, {key: id, title: nameOf(node) || node, lines: [[...TOOLS, CUSTOM].find(m => m.value === mode).name], selected: opened === node,
        ...(found && found.state !== 'ok' ? {badge: {text: 'no permission'}} : {}), onPress: () => { opened = opened === node ? null : node; shell().refresh(id); }});
      if (!found) ui.text(page, saveFirst, {fg: theme.dim, marginBottom: 1});
      else if (found.state !== 'ok') ui.callout(page, 'warn', clean(found.hint));
      if (opened === node) connection(ui, page, entry);
    });
    const add = node => {
      // A tool may have been chosen since the page was drawn.
      const {mcp} = draft.fields;
      if (mcp.some(m => m.node === node)) { shell().note('This connection is in the list already.', 'warn'); return; }
      draft.fields.mcp = [...mcp, {node}]; opened = node; typed = ''; find.delete(node);
      shell().refresh(`mcp:${node}`);
    };
    ui.button(page, {key: 'mcp:add', marginBottom: 1, label: '+ Add a connection…', onPress: async () => {
      const tree = await browseApps('Choose an MCP APP', n => n.id !== form.self && !draft.fields.mcp.some(m => m.node === n.id));
      if (tree && shell().page === 'connections' && !shell().ui.overlay) shell().ui.openTree({...tree, anchor: shell().ui.ring.find(e => e.key === 'mcp:add')?.el, pick: add});
    }});
    const row = ui.row(page, {alignItems: 'flex-end'});
    ui.input(row, {key: 'mcp:id', label: 'Or by its ID', placeholder: 'The ID of an MCP APP', value: typed, onInput: v => { typed = v.trim(); }});
    ui.button(row, {key: 'mcp:addId', label: 'Add', marginBottom: 1, onPress: () => { if (typed) add(typed); else shell().ui.focusKey('mcp:id'); }});
  }

  function connection(ui, page, entry) {
    const {node} = entry, mode = toolMode(entry.tools), id = `tools:${node}`;
    const change = next => { draft.fields.mcp = draft.fields.mcp.map(m => m.node === node ? {node, ...(next ? {tools: next} : {})} : m); };
    const box = ui.box(page, {flexDirection: 'column', flexShrink: 0, paddingLeft: 2, marginBottom: 1}), modes = mode === 'custom' ? [...TOOLS, CUSTOM] : TOOLS;
    ui.dropdown(box, {key: id, label: 'Tools', value: mode, options: modes, hint: modes.find(m => m.value === mode).hint, onChange: v => {
      const known = tools.get(node)?.list;
      if (v !== 'custom') change({all: undefined, readOnly: {readOnly: true}, selected: {allow: (known ?? []).filter(t => mode === 'all' || t.readOnly).map(t => t.name)}}[v]);
      shell().refresh(id);
    }});
    if (mode === 'selected') choose(ui, box, node, () => draft.fields.mcp.find(m => m.node === node).tools.allow, allow => change({allow}));
    ui.button(box, {key: `remove:${node}`, label: 'Remove', kind: 'danger', onPress: () => { draft.fields.mcp = draft.fields.mcp.filter(m => m.node !== node); opened = null; shell().refresh('mcp:add'); }});
  }

  function choose(ui, parent, node, chosen, set) {
    const known = tools.get(node);
    if (!known) {
      const mine = {};
      tools.set(node, mine);
      void api.tools({node}).then(list => { mine.list = list; }, e => { mine.error = e.message; }).then(() => { if (tools.get(node) === mine && shell().page === 'connections') redraw(); });
    }
    const {list, error: failed} = tools.get(node);
    if (failed) {
      ui.callout(parent, 'warn', `The tools could not be read, so write their names. ${clean(failed)}`);
      ui.textarea(parent, {key: `names:${node}`, label: 'Names of the tools', hint: 'One per line', value: chosen().join('\n'), onInput: v => set(v.split('\n').map(l => l.trim()).filter(Boolean))});
      ui.button(parent, {key: `reread:${node}`, label: 'Read the tools again', marginBottom: 1, onPress: () => { tools.delete(node); shell().refresh(`tools:${node}`); }});
      return;
    }
    if (!list) { ui.text(parent, 'Reading the tools…', {fg: theme.dim, marginBottom: 1}); return; }
    const gone = chosen().filter(n => !list.some(t => t.name === n));
    if (gone.length) ui.text(parent, clean(`Chosen, but not offered to this APP: ${gone.join(', ')}`), {fg: theme.warn, wrapMode: 'word', marginBottom: 1});
    let shown = list;
    const row = ui.row(parent, {marginBottom: 1});
    const pick = (key, label, test) => ui.button(row, {key: `${key}:${node}`, label, onPress: () => { const names = new Set(shown.map(t => t.name)); set([...chosen().filter(n => !names.has(n) && !(shown === list && gone.includes(n))), ...shown.filter(test).map(t => t.name)]); shell().refresh(); }});
    pick('pickAll', 'Select all', () => true); pick('pickNone', 'Unselect all', () => false); pick('pickRead', 'Select read-only', t => t.readOnly);
    if (list.length > FEW) ui.input(parent, {key: `find:${node}`, label: 'Find', value: find.get(node) ?? '', placeholder: 'A name or a word of the description', onInput: v => { find.set(node, v); fill(); }});
    const place = ui.box(parent, {flexDirection: 'column', flexShrink: 0, marginBottom: 1});
    const fill = () => {
      const word = (find.get(node) ?? '').trim().toLowerCase();
      shown = word && list.length > FEW ? list.filter(t => `${t.name}\n${t.title ?? ''}\n${t.description ?? ''}`.toLowerCase().includes(word)) : list;
      ui.clear(place);
      for (const t of shown) ui.checkbox(place, {key: `tool:${node}:${t.name}`, label: clean(t.name), ...(t.readOnly ? {tag: {text: 'read-only', fg: theme.dim}} : {}), detail: clean((t.description ?? t.title ?? '').trim().split(/\n\s*\n/)[0]), value: chosen().includes(t.name),
        onChange: on => set(on ? [...chosen(), t.name] : chosen().filter(n => n !== t.name))});
      if (!shown.length) ui.text(place, list.length ? 'No tool matches.' : 'The server offers no tools.', {fg: theme.dim});
    };
    fill();
  }

  // ---- Settings

  function settingsPage(ui, page) {
    if (wait(ui, page)) return;
    const f = draft.fields, set = k => v => { f[k] = v; };
    ui.text(page, 'New sessions start with the model, the instructions and the project settings; a session that exists keeps its own.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    if (!models && works()) {
      const mine = models = {list: null};
      void api.models().then(list => { mine.list = list; }, () => { mine.list = []; }).then(() => { if (models === mine && shell().page === 'settings') redraw(); });
    }
    const list = models?.list ?? [], other = (value, known) => value && !known.some(o => o.value === value) ? [{name: clean(value), value}] : [];
    const agent = ui.section(page, 'Agent'), row = ui.row(agent);
    if (list.length) {
      const usual = list.find(m => m.isDefault), known = list.map(m => ({name: clean(m.name ?? m.id), value: m.id, description: clean(m.description ?? '')}));
      ui.dropdown(row, {key: 'set:model', label: 'Model', value: f.model, grow: 2, options: [{name: usual ? `Default (${clean(usual.name ?? usual.id)})` : 'Default', value: ''}, ...known, ...other(f.model, known)], onChange: v => { f.model = v; const m = list.find(x => x.id === v); if (m && f.effort && !m.efforts.includes(f.effort)) f.effort = ''; shell().refresh('set:model'); }});
      const m = list.find(x => x.id === f.model) ?? (f.model ? null : usual), efforts = (m?.efforts ?? []).map(e => ({name: clean(e), value: e}));
      if (m) ui.dropdown(row, {key: 'set:effort', label: 'Effort', value: f.effort, options: [{name: m.defaultEffort ? `Default (${clean(m.defaultEffort)})` : 'Default', value: ''}, ...efforts, ...other(f.effort, efforts)], onChange: set('effort')});
      else ui.input(row, {key: 'set:effort', label: 'Effort', value: f.effort, placeholder: 'Default', onInput: set('effort')});
    } else {
      ui.input(row, {key: 'set:model', label: 'Model', value: f.model, placeholder: 'Default', onInput: set('model')});
      ui.input(row, {key: 'set:effort', label: 'Effort', value: f.effort, placeholder: 'Default', onInput: set('effort')});
    }
    ui.textarea(agent, {key: 'set:instructions', label: 'Instructions', hint: 'What every agent of this APP should keep to', value: f.instructions, onInput: set('instructions')});

    const project = ui.section(page, 'Project');
    ui.lookup(project, {key: 'set:cwd', label: 'Default folder', value: f.cwd, placeholder: 'The home folder of whoever works', hint: 'Used where the permissions of the session open it', onInput: set('cwd'), browse: () => browseFolders()(f.cwd)});
    ui.checkbox(project, {key: 'set:projectInstructions', label: 'Read AGENTS.md of the project', detail: 'CLAUDE.md where there is no AGENTS.md', value: f.projectInstructions, onChange: set('projectInstructions')});
    ui.checkbox(project, {key: 'set:projectSkills', label: 'Use the skills of the project', detail: 'From .agents/skills and .claude/skills', value: f.projectSkills, onChange: set('projectSkills')});
    ui.textarea(project, {key: 'set:skills', label: 'More folders with skills', height: 3, hint: 'Whole paths, one per line', value: f.skills, onInput: set('skills')});

    const abilities = ui.section(page, 'Abilities', 'They count from the next turn, also in the sessions that exist.');
    if (f.imagegen !== undefined) ui.checkbox(abilities, {key: 'set:imagegen', label: 'Generate images', detail: 'Uses the limits of the account', value: f.imagegen, onChange: set('imagegen')});
    ui.checkbox(abilities, {key: 'set:pappai', label: 'Give the agent the pappai tools', detail: 'Only with the permissions of its session', value: f.pappai, onChange: set('pappai')});
    ui.checkbox(abilities, {key: 'set:strict', label: 'Do not start when a connection fails', detail: 'Otherwise the session starts without it', value: f.strict, onChange: set('strict')});
  }

  function limitsPage(ui, page) {
    if (wait(ui, page)) return;
    const f = draft.fields, set = k => v => { f[k] = v; };
    ui.text(page, 'They hold at once, for all sessions of this account and those of its profiles.', {fg: theme.dim, wrapMode: 'word', marginBottom: 1});
    ui.input(page, {key: 'limit:maxSessionSize', label: 'Largest session', value: f.maxSessionSize, placeholder: '200MB', hint: 'A session that has grown past it takes no more messages', onInput: set('maxSessionSize')});
    ui.input(page, {key: 'limit:maxActiveTurns', label: 'Turns at the same time', value: f.maxActiveTurns, placeholder: '4', onInput: set('maxActiveTurns')});
    ui.input(page, {key: 'limit:unboundDays', label: 'Days to keep unused sessions', value: f.unboundDays, placeholder: '30', hint: 'Only sessions without a lease of their own; the others live as long as their lease', onInput: set('unboundDays')});
  }

  async function save() {
    if (!draft?.dirty) { shell().note('Nothing to save.', 'info'); return; }
    let result;
    try { result = await api.save({config: toConfig(state.config, draft.fields), baseVersion: state.version}); } catch (e) {
      if (e.code === 'version_conflict') { await read(); shell().note('The settings have changed meanwhile. Check them and save again.', 'warn'); return; }
      const place = placeOf(e.data?.path);
      if (place) { const [id, key] = place; if (key) shell().ui.setError(key, e.message); shell().go(id, key); }
      throw e;
    }
    draft.saved = structuredClone(draft.fields);
    await read();
    const warnings = result.warnings.filter(w => w.field.startsWith('/mcp'));
    if (warnings.length) shell().note('Saved, but this APP lacks permissions for a connection: see Connections.', 'warn'); else shell().note('Saved.');
  }

  return {
    read, save, works, browseFolders, redraw,
    /** What the pages of sessions say while the account does not work: {text, blocks}; null when it works or is not known yet. */
    get trouble() {
      if (!state || works()) return null;
      const {account: a} = state;
      return {text: a.mode === 'lease' ? 'The account of the other APP cannot be used now: see the page Account.' : a.state === 'error' ? 'The account does not answer: see the page Account.' : 'Sign in on the page Account to work with sessions.', blocks: !['expired', 'error'].includes(a.state)};
    },
    get lent() { return state?.lent; },
    get dirty() { return draft?.dirty ?? false; },
    discard: () => draft.discard(),
    stop: () => { stopped = true; clearTimeout(polling); clearTimeout(redrawing); },
    pages: [
      {id: 'account', title: 'Account', hint: 'Who the agent works as', saves: false, render: accountPage, badge: () => !state ? null : !works() ? 'err' : state.account.problem ? 'warn' : null},
      {id: 'connections', title: 'Connections', hint: 'MCP servers', render: connectionsPage, badge: () => state?.mcp.some(m => m.state !== 'ok') ? 'warn' : null},
      {id: 'settings', title: 'Settings', hint: 'How new sessions begin', render: settingsPage},
      {id: 'limits', title: 'Limits', hint: 'Size, turns, retention', hidden: () => !own(), render: limitsPage},
    ],
  };
}
