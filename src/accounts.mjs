// Several sign-ins of one APP, one of them in use. A switch waits for the turns that run, and new turns wait for the switch.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MethodError } from './runtime.mjs';

/** Less than the five minutes of a call: who waits learns why it did not work. It also ends the wait of an agent that starts
 *  a turn from its own turn, for which the switch waits. */
const WAIT_MS = 4 * 60_000;
export const WAIT = Symbol('wait');

/** What begins a turn goes through here. */
export class Gate {
  #turns; #waitMs; #entered = 0; #opening = null; #idle = null; #waiting = new Map();

  /** turns: how many run now, besides those that are being started through enter() */
  constructor({turns = () => 0, waitMs = WAIT_MS} = {}) { this.#turns = turns; this.#waitMs = waitMs; }

  get closed() { return this.#opening !== null; }
  get count() { return this.#entered + this.#turns(); }

  /** Runs what begins a turn, or a task as a whole. Answers WAIT when the gate is closed. */
  async enter(run) {
    if (this.#opening) return WAIT;
    this.#entered++;
    try { return await run(); } finally { this.#entered--; this.changed(); }
  }
  /** Tries again as long as the answer is WAIT. The wait is outside of the attempt, so it holds no queue. key: for drop() */
  async pass(attempt, {key, signal} = {}) {
    for (const end = Date.now() + this.#waitMs; ; ) {
      const result = await attempt();
      if (result !== WAIT) return result;
      if (this.#opening) await this.#wait(key, signal, end - Date.now());
    }
  }
  async #wait(key, signal, ms) {
    const left = Promise.withResolvers(), stop = () => left.reject(new MethodError('agent.turn_failed', 'The turn was interrupted before it began'));
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, {once: true});
    const timer = setTimeout(() => left.reject(new MethodError('agent.busy', 'The account is being switched and waits for running turns. Try again later')), Math.max(ms, 0));
    const same = this.#waiting.get(key) ?? new Set();
    this.#waiting.set(key, same.add(stop));
    try { await Promise.race([this.#opening.promise, left.promise]); } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      same.delete(stop);
      if (!same.size) this.#waiting.delete(key);
    }
  }
  /** Sends away what waits under this key. */
  drop(key) { for (const stop of [...this.#waiting.get(key) ?? []]) stop(); }

  /** A turn has ended. */
  changed() { if (this.#idle && this.count === 0) this.wake(); }
  /** Resolves when no turn runs, or after wake(). */
  idle() { if (this.count === 0) return Promise.resolve(); return (this.#idle ??= Promise.withResolvers()).promise; }
  wake() { this.#idle?.resolve(); this.#idle = null; }
  close() { this.#opening ??= Promise.withResolvers(); }
  open() { this.#opening?.resolve(); this.#opening = null; }
}

export class Accounts {
  #o; #state; #adding = null; #switching = null; #signing = Promise.resolve(); #listeners = new Set();

  /**
   * @param {object} options
   * @param {string} options.file  what is known of the accounts; no secrets
   * @param {string} options.root  the folder with a folder for each account; what is not in the file is deleted there. The first
   *   account is `main`, for which the APP may have another place
   * @param {Gate} options.gate
   * @param {(id: string) => Promise<{state: string, label?: string, plan?: string} | null>} options.status  null: as it was last seen
   * @param {(id: string) => Promise<object>} options.signIn  an object with signIn, start() or open(), cancel(), status() and onChange(), for an account that is not in use
   * @param {(id: string) => Promise<void>} [options.free]  that object is not needed any more
   * @param {(id: string) => Promise<void>} options.logout
   * @param {(from: string, to: string) => void} [options.move]  (both are the same for a new key of the account in use) puts the sign-in in place while the provider does not run; doing it again must do no harm, and when it throws nothing has changed
   * @param {(from: string, to: string) => Promise<void>} [options.use]  the same while it runs
   * @param {() => Promise<void>} options.interrupt  ends all turns
   * @param {(id: string, key: string, settings: {model?: string, effort?: string}) => Promise<{warnings?: string[]}>} [options.addKey]  checks a key and
   *   keeps it for this account; when it throws nothing has changed. For the account in use, use(id, id) puts it in place afterwards
   * @param {(id: string, settings: {model?: string, effort?: string}) => Promise<void>} [options.check]  throws when the account cannot have these settings
   */
  constructor(options) {
    const move = options.move ?? (() => {});
    this.#o = {check: async () => {}, free: async () => {}, use: async (from, to) => move(from, to), log: m => console.error(m), ...options};
    this.#state = {selected: 'main', accounts: {main: {}}};
    let text = null;
    try { text = readFileSync(options.file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (text !== null) try { this.#state = JSON.parse(text); } catch (e) { throw new Error(`${options.file} is damaged: ${e.message}`); }
    // The APP ended while a switch was made, or while one waited.
    for (const step of ['moving', 'next']) { const to = this.#state[step]; if (to) { this.#begin(to); move(this.#state.selected, to); this.#switched(to); } }
    let folders = [];
    try { folders = readdirSync(options.root); } catch { /* there was only one */ }
    for (const id of folders) if (!this.#state.accounts[id]) this.#remove(id);
  }

  #save() {
    const {file} = this.#o;
    mkdirSync(dirname(file), {recursive: true, mode: 0o700});
    writeFileSync(`${file}.new`, JSON.stringify(this.#state, null, 2) + '\n', {mode: 0o600});
    renameSync(`${file}.new`, file);
  }
  #remove(id) { try { rmSync(join(this.#o.root, id), {recursive: true, force: true}); } catch (e) { this.#o.log(`the folder of an account stays: ${e.code}`); } }
  /** Written down first: until #switched nobody could tell whose sign-in is in place. */
  #begin(to) { this.#state.moving = to; delete this.#state.renew; this.#save(); }
  #switched(to) {
    const {selected, accounts} = this.#state;
    this.#state.selected = to;
    delete this.#state.moving;
    // Another new key may have come for it meanwhile.
    if (this.#state.next === to && !this.#state.renew) delete this.#state.next;
    if (selected !== to) delete this.#state.renew;
    // Nobody is signed in there any more.
    if (selected !== to && accounts[selected]?.state === 'login_required') { delete accounts[selected]; this.#remove(selected); }
    this.#save();
  }
  #find(name) {
    const {accounts} = this.#state, ids = accounts[name] ? [name] : Object.keys(accounts).filter(id => accounts[id].label === name);
    if (ids.length === 1) return ids[0];
    throw new MethodError('account_not_found', ids.length ? `Several accounts are called ${name}: give the ID` : 'No such account', {path: '/account'});
  }

  onChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #changed() { for (const l of this.#listeners) l(); }

  get selected() { return this.#state.selected; }
  /** {account, turns} while a switch waits, else null. */
  get switching() { const {next} = this.#state; return next ? {account: next, turns: this.#o.gate.count} : null; }
  /** What the account in use gives to the turns of a session without a choice: {model?, effort?}. */
  get defaults() { const {model, effort} = this.#state.accounts[this.#state.selected] ?? {}; return {...(model ? {model} : {}), ...(effort ? {effort} : {})}; }
  /** What a sign-in beside the account in use waits for, as `signIn` of that object. */
  get pending() { return this.#adding?.own.signIn ?? null; }

  async #look(id) {
    // What cannot be asked now must not hold a switch.
    const now = await this.#o.status(id).catch(e => { this.#o.log(`the state of an account is not known: ${e.message}`); return null; }), entry = this.#state.accounts[id];
    if (!now || !entry) return entry ?? {state: 'login_required'};
    const {state, label = entry.label, plan = entry.plan} = now;
    if (state !== entry.state || label !== entry.label || plan !== entry.plan) { const {label: _, plan: __, ...rest} = entry; this.#state.accounts[id] = {...rest, state, ...(label ? {label} : {}), ...(plan ? {plan} : {})}; this.#save(); }
    return this.#state.accounts[id];
  }
  async list() {
    const rows = await Promise.all(Object.keys(this.#state.accounts).map(async id => ({account: id, ...await this.#look(id)}))), {selected} = this.#state;
    return {accounts: rows.filter(r => r.state !== 'login_required').map(({account, label, plan, key, state, model, effort}) => ({account, ...(label ? {label} : {}), ...(plan ? {plan} : {}), ...(key ? {key} : {}), state, ...(account === selected ? {selected: true} : {}), ...(model ? {model} : {}), ...(effort ? {effort} : {})})),
      ...(this.switching ? {switching: this.switching} : {})};
  }

  // ---- Signing in and out

  /** Begins a sign-in: a new account, or a known one again. {selected: true}: it is the one in use, where the APP signs in as ever. */
  login(input = {}) { return this.#signing = this.#signing.catch(() => {}).then(() => this.#login(input)); }
  async #login({account}) {
    const {selected} = this.#state;
    const id = account !== undefined ? this.#find(account) : (await this.#look(selected)).state === 'login_required' ? selected : `a${randomUUID().slice(0, 8)}`;
    if (id === selected) return {account: id, selected: true};
    await this.cancel();
    const own = await this.#o.signIn(id), adding = this.#adding = {id, own, done: null};
    own.onChange((_, {signedIn} = {}) => { if (signedIn) void this.finish(id).catch(e => this.#o.log(`a new account was not kept: ${e.message}`)); });
    try { return {account: id, ...(own.start ? await own.start() : {window: true})}; } catch (e) { if (this.#adding === adding) await this.cancel(); throw e; }
  }
  /**
   * Signs in with a key: a new account, or a new key of a known one. Without a sign-in yet the account is in use at once.
   * Answers {account, selected?, state?, turns?, warnings?}: state and turns as select() for the account in use.
   */
  loginWithKey(input) { return this.#signing = this.#signing.catch(() => {}).then(() => this.#loginWithKey(input)); }
  async #loginWithKey({key: given, account, label, model, effort}) {
    const key = typeof given === 'string' ? given.trim() : '';
    // It becomes a header of a request.
    if (!/^[\x21-\x7e]+$/.test(key)) throw new MethodError('invalid_key', 'A key is one word without spaces', {path: '/key'});
    const {selected} = this.#state, id = account !== undefined ? this.#find(account) : (await this.#look(selected)).state === 'login_required' ? selected : `a${randomUUID().slice(0, 8)}`;
    const old = account !== undefined ? this.#state.accounts[id] : {}, settings = this.#merge(old, {model, effort});
    let warnings;
    if (this.#adding?.id === id) await this.cancel();
    try { ({warnings} = await this.#o.addKey(id, key, settings)); } catch (e) { if (!this.#state.accounts[id]) this.#remove(id); throw e; }
    // Of a short one, such as a server at home may have, four characters would be too much.
    const shown = key.length < 12 ? null : `…${key.slice(-4)}`, own = old.label === old.key || old.label === 'key' ? undefined : old.label;
    this.#state.accounts[id] = {state: 'ok', label: label ?? own ?? shown ?? 'key', ...(shown ? {key: shown} : {}), ...settings};
    this.#save();
    const used = id === this.#state.selected ? {selected: true, ...await this.#renew()} : {};
    if (!used.selected) this.#changed();
    return {account: id, ...used, ...(warnings?.length ? {warnings} : {})};
  }
  #merge({model, effort}, given) {
    const next = {model: given.model === undefined ? model : given.model, effort: given.effort === undefined ? effort : given.effort};
    return {...(next.model ? {model: next.model} : {}), ...(next.effort ? {effort: next.effort} : {})};
  }
  /** The model and the effort of an account; null takes one away. */
  async settings({account, model, effort}) {
    const id = this.#find(account);
    await this.#o.check(id, this.#merge(this.#state.accounts[id], {model, effort}));
    const now = this.#state.accounts[id];
    if (!now) throw new MethodError('account_not_found', 'No such account', {path: '/account'});
    const {model: _, effort: __, ...rest} = now;
    this.#state.accounts[id] = {...rest, ...this.#merge(now, {model, effort})};
    this.#save();
    this.#changed();
    return {};
  }
  /** The program that signs in, for an account whose sign-in has a window. */
  open(id) {
    if (this.#adding?.id !== id) throw new MethodError('account_not_found', 'This sign-in was cancelled');
    return this.#adding.own.open();
  }
  /** The sign-in has ended. Returns whether it worked. */
  async finish(id) {
    const adding = this.#adding;
    if (adding?.id !== id) return false;
    const now = await adding.own.status();
    if (this.#adding !== adding) return false;
    if (now.state !== 'ok') { await this.cancel(); return false; }
    this.#adding = null;
    const {model, effort} = this.#state.accounts[id] ?? {};
    this.#state.accounts[id] = {...(model ? {model} : {}), ...(effort ? {effort} : {}), state: 'ok', ...(now.label ? {label: now.label} : {}), ...(now.plan ? {plan: now.plan} : {})};
    this.#save();
    await this.#o.free(id);
    this.#changed();
    return true;
  }
  async cancel() {
    const adding = this.#adding;
    this.#adding = null;
    if (!adding) return;
    await adding.own.cancel?.();
    await this.#o.free(adding.id);
    if (!this.#state.accounts[adding.id]) this.#remove(adding.id);
  }
  async logout({account}) {
    const id = this.#find(account), inUse = () => id === this.#state.selected;
    if (this.#state.moving) await this.#switching?.catch(() => {});
    if (inUse()) delete this.#state.renew;
    if (this.#state.next === id || (inUse() && this.#state.next)) this.#stay();
    if (this.#adding?.id === id) await this.cancel();
    await this.#o.logout(id);
    if (inUse()) this.#state.accounts[id] = {state: 'login_required'}; else { delete this.#state.accounts[id]; this.#remove(id); }
    this.#save();
    this.#changed();
    return {};
  }

  // ---- The choice

  /** No switch any more: the turns that wait go on. */
  #stay() {
    delete this.#state.next;
    this.#save();
    this.#o.gate.wake();
    if (!this.#state.moving) this.#o.gate.open();
  }
  /** interrupt: the turns that run do not hold the switch. */
  async select({account, interrupt = false}) {
    const id = this.#find(account);
    // A switch to itself puts a new key in place: that one is not taken back.
    if (id === (this.#state.moving ?? this.#state.selected) && this.#state.next !== id && !this.#state.renew) { this.#stay(); await this.#switching; this.#changed(); return {state: 'ok'}; }
    return this.#switch(id, interrupt);
  }
  /** Puts the account in use in place again after the running turns, for new settings of the APP. */
  refresh() { return this.#renew(); }
  /** renew: the account in use has something new to put in place. It outlives a switch that is chosen and taken back; after a
   *  switch to another account it is in place whenever this one is used again. */
  async #renew() {
    const {next, selected} = this.#state;
    this.#state.renew = true;
    if (!next || next === selected) return this.#switch(selected);
    this.#save();
    this.#changed();
    return {state: 'waiting', turns: this.#o.gate.count};
  }
  async #switch(id, interrupt = false) {
    const {gate} = this.#o;
    this.#state.next = id;
    this.#save();
    gate.close();
    this.#switching ??= this.#run().finally(() => { this.#switching = null; });
    // Who does not wait for it must not end the APP; the log has the error.
    this.#switching.catch(() => {});
    if (interrupt) await this.#o.interrupt();
    if (gate.count === 0 || this.#state.moving) await this.#switching;
    this.#changed();
    return this.switching ? {state: 'waiting', turns: gate.count} : {state: 'ok'};
  }
  async #run() {
    const {gate} = this.#o;
    try {
      while (this.#state.next) {
        await gate.idle();
        const {selected, next: to} = this.#state;
        if (!to || gate.count) continue;
        await this.#look(selected);
        // It may have been taken back meanwhile.
        if (this.#state.next !== to) continue;
        this.#begin(to);
        await this.#o.use(selected, to);
        this.#switched(to);
      }
    } catch (e) {
      delete this.#state.next; delete this.#state.moving; delete this.#state.renew;
      this.#save();
      this.#o.log(`the account was not switched: ${e.message}`);
      throw e;
    } finally { gate.open(); this.#changed(); }
  }
}
