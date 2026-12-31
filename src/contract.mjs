// The contract of an agent APP: agent.* for its users, account.* for the profiles that use its account.
const string = {type: 'string'}, integer = {type: 'integer'}, boolean = {type: 'boolean'};
const strings = {type: 'array', items: string};
const describe = (schema, description) => ({...schema, description});
const object = (properties = {}, required = []) => ({type: 'object', additionalProperties: false, ...(required.length ? {required} : {}), properties});
const open = (properties = {}) => ({type: 'object', properties});

const session = describe(string, 'The ID of the session.');
const tools = object({readOnly: boolean, allow: strings, deny: strings});
const mcp = describe({type: 'array', items: object({node: describe(string, 'The APP that holds the MCP connection.'), tools}, ['node'])}, 'The MCP connections of the agent.');
const settingFields = {
  model: string, effort: string,
  instructions: describe(string, 'Added to the instructions of the APP.'),
  cwd: describe(string, 'The working directory of the agent: an absolute path that the lease of the session opens.'),
  project: describe(object({instructions: boolean, skills: boolean}), 'Whether to load AGENTS.md (CLAUDE.md where it is missing) and the skills in .agents/skills and .claude/skills, from the root of the repository down to cwd. Both by default.'),
  skills: describe(strings, 'More directories with skills, absolute paths that the lease of the session opens.'),
};
const settings = object(settingFields);
const strict = describe(boolean, 'Fail when an MCP connection is not available, instead of starting without it.');
const input = describe(string, 'The message. May come on stdin instead.');
const lease = describe(string, 'The ID of a lasting lease that you gave this APP: the agent works with its files, processes and rights. Needs delegate of at least 1.');
const config = extra => object({
  account: describe({anyOf: [{const: 'self'}, object({lease: string}, ['lease'])]}, '"self" signs in here; {"lease": "LEASE_ID"} uses the account of another APP.'),
  mcp, pappai: describe(boolean, 'Give the agent the pappai tools, with the rights of its lease.'), ...extra,
  defaults: object({...settingFields, strict}),
  limits: describe(object({maxSessionSize: {type: ['string', 'integer']}, maxActiveTurns: integer, unboundDays: describe(integer, 'Sessions without a lease are deleted after this many days without use, 30 by default.')}), 'Only with the account "self".'),
});

const provider = describe(object({
  baseUrl: describe(string, 'The address before `/responses` and `/models`, such as "https://api.example.com/v1".'),
  name: describe(string, 'How people see it; the host of the address by default.'),
  models: describe({type: 'array', items: object({id: string, window: describe(integer, 'Tokens.'), efforts: describe(strings, 'From the weakest to the strongest.'), images: describe(boolean, 'It reads images.')}, ['id'])}, 'Adds to the list of the provider or corrects it.'),
}, ['baseUrl']), 'Another provider with the Responses API and tools; its accounts sign in with a key. It can be changed only while the APP has neither sessions nor accounts.');

const STREAM_IN = {stdin: 'optional'}, STREAM_OUT = {stdout: 'optional'};
// [input, required, extra fields of the method, what a twin for profiles also takes]
const SESSION = {
  create: ['Create a session that works through a lease.', {lease, title: string, settings, strict}, ['lease'], {}, 'start'],
  list: ['List your sessions, the last used first.', {cursor: string, limit: {type: 'integer', minimum: 1, maximum: 100}, search: string}, [], {readOnly: true}],
  get: ['Read the state of a session: its turn, settings, lease and size.', {session}, ['session'], {readOnly: true}],
  history: ['Read the messages and actions of a session in pages.', {session, from: describe(string, '"start", "end" (default) or a cursor from an earlier page.'),
    direction: describe({enum: ['forward', 'backward']}, 'Backward by default from "end", else forward.'), limit: {type: 'integer', minimum: 1, maximum: 200}}, ['session'], {readOnly: true}],
  send: ['Send a message: it joins the running turn or starts a new one.', {session, input, turn: describe(string, '"new" only starts a turn, a turn ID only joins that turn; without it, whichever is possible.')}, ['session'], {streams: STREAM_IN}, 'start'],
  run: ['Send a message and wait for the result of the turn.', {session, input, turn: string, timeoutMs: describe({type: 'integer', minimum: 1}, 'After it the method answers `working` and the turn goes on.')}, ['session'], {streams: STREAM_IN, timeoutMs: null}, 'start'],
  interrupt: ['Interrupt the running turn.', {session}, ['session'], {}],
  'turn.get': ['Read the state and the result of a turn.', {session, turn: string}, ['session', 'turn'], {readOnly: true}],
  rename: ['Change the title of a session.', {session, title: string}, ['session', 'title'], {}],
  'settings.set': ['Change the model or the effort from the next turn on.', {session, settings: object({model: string, effort: string})}, ['session', 'settings'], {}],
  fork: ['Copy a session with its lease, up to a turn or whole.', {session, turn: string, title: string, settings}, ['session'], {}, 'start'],
  compact: ['Replace the history that the model sees by a summary, in a turn of its own. What people read of the history stays, and the size of the session does not shrink.', {session}, ['session'], {}, 'start'],
  handoff: ['Write a summary that a new session can start from.', {session}, ['session'], {streams: STREAM_OUT, timeoutMs: null}, 'start'],
  export: ['Tell in which formats a session can go to another APP and what each loses; with `format`, write it to stdout. It holds what the agent has read and what its tools answered, and neither the lease nor the instructions.',
    {session, format: describe(string, 'One of `formats`. Without it nothing is written.')}, ['session'], {streams: STREAM_OUT, timeoutMs: null}],
  import: ['Create a session that goes on with an exported one. `transfer.takes` in `agent.status` lists the formats. The session is new: it has a lease, settings and instructions of its own.',
    {lease, title: string, settings, strict}, ['lease'], {streams: {stdin: 'required'}, timeoutMs: null}, 'start'],
  delete: ['Delete a session with its history.', {session}, ['session'], {}],
};
const EXECUTE = ['Run one task in a session of its own that is deleted afterwards.', {input, lease: describe(string, 'As in `agent.session.create`; without it the agent has no files, network or rights.'), settings,
  resultSchema: describe({type: 'object'}, 'A JSON Schema for the result.')}, [], {streams: {...STREAM_IN, ...STREAM_OUT}, timeoutMs: null}, 'start'];

const TURN = {session: string, turn: string, state: {enum: ['working', 'ended']}, status: {enum: ['completed', 'interrupted', 'failed']}, error: string};
const EVENTS = {
  'session.changed': ['The history of a session changed.', {session: string}],
  'session.turn': ['A turn started or ended.', TURN],
  'session.turn.output': ['The result of a turn that ended.', {session: string, turn: string, status: string, output: {}, error: string, model: describe(string, 'The model that the turn worked with, where the agent tells it.')}],
  'sessions.changed': ['A session was created, updated or deleted.', {session: string, change: {enum: ['created', 'updated', 'deleted']}}],
};

const doc = (title, terminal) => `This APP runs ${title} sessions for people and other APPs. The agent never has more rights than the lease of its session.

## Work with sessions

1. Create a lasting lease for this APP with \`$.new.lease\`: \`{"name": "session", "to": ["THIS_APP"], "delegate": 1, "exec": true, "files": …, "rpc": …}\`. You need the permission \`{"node": "THIS_APP", "lease": true}\`.
2. \`agent.session.create({"lease": "LEASE_ID"})\` returns \`{session}\`. The lease stays with the session: closing it deletes the session, suspending it stops the turns.
3. \`agent.session.send({session, input})\` starts a turn or joins the running one. \`agent.session.run\` also waits for the result; \`agent.session.turn.output\` reports it.

For a single answer use \`agent.execute\`.

A session belongs to whoever gave its lease: \`agent.session.*\` and the events of sessions work only for its owner and the leases of its owner. To everybody else it looks like a missing one. A scheduler that calls for you is not you: let it send an event to an APP that owns the session.

## Account

With \`"account": "self"\` this APP signs in and holds the sessions. With \`"account": {"lease": "LEASE_ID"}\` it is a profile: it has MCP connections, defaults and callers of its own and uses the account of another APP, the main one. ${terminal ? `Both are set in the terminal, \`${terminal.name}\`, on the page Account: sign in to the main APP and share its account with the profile, then choose that account in the profile.

Without a terminal` : 'For a profile'} the owner of the main APP creates the lease with \`$.new.lease\` on \`MAIN_APP/+\`: \`{"name": "profile", "to": ["PROFILE_APP"], "rpc": [{"node": "MAIN_APP", "methods": "account.**", "events": ["agent.status.changed", "account.**"]}]}\`.

| Who | Needs the permission |
| --- | --- |
| The main APP | \`{"network": true}\`, \`{"node": ".", "events": ["agent.status.changed", "account.**"]}\` and \`{"node": "PROFILE_APP", "lease": true}\` for each profile |
| A profile | \`{"node": "MAIN_APP", "lease": true}\` |
| An APP with \`mcp\` in its configuration | \`{"node": "MCP_APP", "methods": "mcp.use"}\` for each connection. The lease of a session does not need it |

\`agent.status\` names what is missing.${terminal ? `

## Who may change the settings

Whoever may call \`${terminal.name}\` may also change the settings, sign out, share the account and delete every session of this APP. Give other people a profile of their own instead.` : ''}`;

/**
 * The features of an APP with several accounts.
 * @param {{name: string, title: string, handler?: string, login?: string, key?: string}} options name: before `.accounts`; login: how a script signs in, for a provider that gives an address and a code; key: the same for a key
 */
export function accountFeatures({name, title, handler = 'main', login, key}) {
  const account = describe(string, 'The ID or the e-mail address from the list.'), space = `${name}.accounts`;
  const method = (description, properties = {}, required = [], extra = {}) => ({type: 'method', handler, description, ...extra, schema: {input: object(properties, required)}});
  return {
    [space]: {type: 'document', description: `The ${title} accounts of this APP.`, doc: `This APP can be signed in with several accounts and works with one of them. The sessions belong to the APP, so they go on with any account. The page Account of \`${name}.terminal\` does the same as these methods${login ? '' : ', and only there one signs in'}. Profiles use the account that is selected here.`},
    [`${space}.list`]: method('List the accounts, and a switch that waits for running turns.', {}, [], {readOnly: true}),
    ...(login ? {[`${space}.login`]: method(`${[login, key].filter(Boolean).join(' ')} Adds an account beside the one in use. With \`account\`: sign in to that one again.`, {account, ...(key ? {
      key: describe(string, 'An API key. It is stored in the APP, and no method gives it back.'), label: describe(string, 'How the account is called; the end of the key by default.'),
      model: describe(string, 'With a key: the model for sessions that choose none.'), effort: describe(string, 'With a key: the effort for that model.')} : {})})} : {}),
    ...(key ? {[`${space}.settings`]: method('Change what sessions without a choice of their own work with. null takes a value away.', {account, model: {type: ['string', 'null']}, effort: {type: ['string', 'null']}}, ['account'])} : {}),
    [`${space}.select`]: method('Work with another account. Running turns end first, and new ones wait for the switch; the answer is then `waiting`. Selecting the present account takes it back.', {account, interrupt: describe(boolean, 'Interrupt the running turns instead of waiting for them.')}, ['account']),
    [`${space}.logout`]: method('Sign out of one account. The sessions stay, and no other account takes its place by itself.', {account}, ['account']),
  };
}

/**
 * The features that every agent APP declares; the APP adds its sign-in.
 * @param {{title: string, handler?: string, imagegen?: boolean, provider?: boolean, terminal?: {name: string, handler: string}}} options title: the name of the agent for people; imagegen: it can draw; provider: it can work with another provider;
 *   terminal: its own program on a terminal: the name of the method and the handler, a process for each call
 */
export function agentFeatures({title, handler = 'main', imagegen = false, provider: other = false, terminal}) {
  const method = ([description, properties, required, extra], change = x => x) =>
    ({type: 'method', handler, description, ...extra, schema: {input: change(object(properties, required))}});
  // The profile adds its own lease with the MCP connections, which the main APP cannot give itself.
  const twin = (entry, asks = false) => method(entry, schema => {
    const {lease: own, strict: _, ...properties} = schema.properties;
    return object({...properties, ...(asks ? {callers: describe({type: ['array', 'null'], items: string}, 'For whom the profile asks; null for all its sessions.')} : {}), ...(own ? {userLease: string, strict} : {}), ...(entry[4] ? {mcpLease: string, mcp, pappai: boolean, ...(imagegen ? {imagegen: boolean} : {})} : {})},
      [...(schema.required ?? []).map(n => n === 'lease' ? 'userLease' : n), ...(asks ? ['callers'] : [])]);
  });
  const LEND = 'The files, rights and processes of the agent while this window is open. Without it only sessions with a lease of their own can run.';
  const windowLease = describe(string, 'The lease of the window, for a session without a lease of its own.');
  const tty = {handler: terminal?.handler, streams: {terminal: 'required'}, timeoutMs: null};
  const onTerminal = !terminal ? {} : {
    [terminal.name]: {...method([`Open ${title} in a terminal: the sessions, the account, the connections and the settings.`, {}, []]), ...tty, lease: LEND},
    'account.terminal': {...twin(['Open the terminal program of a profile.', {session, lease, settings, strict, cwd: settingFields.cwd, windowLease}, [], {}, 'start']), ...tty},
  };
  const own = terminal?.name.split('.')[0], ALL = 'They show the sessions of everybody, so give them only to those who may use the terminal.';
  const everySession = !terminal ? {} : {
    [`${own}.sessions`]: {type: 'document', description: 'Every session of this APP, as the terminal shows them.', doc: `Sessions that were made in \`${terminal.name}\` belong to nobody, so \`agent.session.*\` does not see them. ${ALL}`},
    [`${own}.sessions.list`]: method(['List every session of this APP, also those of its terminal.', SESSION.list[1], [], {readOnly: true}]),
    [`${own}.sessions.export`]: method(['As `agent.session.export`, for every session of this APP.', ...SESSION.export.slice(1)]),
  };
  const event = ([description, properties]) => ({type: 'event', description, schema: {data: open(properties)}});
  const features = {
    agent: {type: 'document', description: `How to use ${title} sessions, and the permissions they need.`, doc: doc(title, terminal)},
    'agent.status': method(['Read the state of the account, the MCP connections and the configuration.', {}, [], {readOnly: true}]),
    'agent.config.get': method(['Read the configuration.', {}, [], {readOnly: true}]),
    'agent.config.set': method(['Replace the configuration; answers with warnings about missing permissions.', {config: config({...(imagegen ? {imagegen: describe(boolean, 'Let the agents of this APP generate images, and serve the method for it. True by default.')} : {}), ...(other ? {provider} : {})}), baseVersion: {type: 'integer', minimum: 0}, strict: describe(boolean, 'Refuse a configuration that would give warnings.')}, ['config'], {}]),
    'agent.models': method(['List the models of the account and their efforts.', {}, [], {readOnly: true}]),
    'agent.execute': method(EXECUTE),
    'agent.session': {type: 'document', description: 'Sessions: create them, send messages, read the history.', doc: `How to begin is in the document \`agent\`.`},
    'agent.status.changed': event(['The account, the configuration or an MCP connection changed.', {status: open()}]),
    ...onTerminal, ...everySession,
    account: {type: 'document', description: 'For profiles only: the account of this APP, used through a lease.', doc: 'Profiles call these methods through the lease that the owner of this APP gave them. Everybody else uses `agent.*`.'},
    'account.status': method(['Read the state of the account.', {}, [], {readOnly: true}]),
    'account.models': method(['List the models of the account.', {}, [], {readOnly: true}]),
    'account.session': {type: 'document', description: 'For profiles only: their sessions.', doc: 'The same as `agent.session.*`, called by a profile through the lease of this account.'},
    'account.execute': twin(EXECUTE),
  };
  for (const [name, entry] of Object.entries(SESSION)) {
    features[`agent.session.${name}`] = method(entry);
    features[`account.session.${name}`] = twin(entry, name !== 'create' && name !== 'import');
  }
  // Either `userLease` or `windowLease`.
  const [about, properties, , ...more] = SESSION.import;
  features['account.session.import'] = twin([about, {...properties, windowLease}, [], ...more]);
  for (const [name, entry] of Object.entries(EVENTS)) for (const space of ['agent', 'account']) features[`${space}.${name}`] = event(entry);
  return features;
}
