# pappai-agent-kit

Building blocks for [pappai](https://github.com/flinbein/pappai) APPs that run or serve agents.

- [`runtime`](#runtime): the process of a persistent handler.
- [`lease`](#leases-named-by-id): checks a lease that a caller names by its ID.
- [`files`](#files-of-a-lease): reads and writes files with the rights of a lease.
- [`terminal`](#terminals): methods that run a program on the caller's terminal.
- [`accounts`](#several-accounts): several sign-ins of one APP, and a switch that waits for running turns.
- [`bridge`](#mcp-bridge): an MCP server for an agent over a streaming method, which reconnects.
- [`mcp`](#mcp-servers-of-a-session): all MCP servers of a session, with names, a check and the tools of pappai.
- [`transfer`](#sessions-between-apps): a session on its way to another APP.
- `instructions`: what every session is told about pappai, and the request for a summary that another agent can start from.

## Runtime

```js
import { createRuntime, MethodError } from '@flinbein/pappai-agent-kit/runtime';

const runtime = createRuntime({
  methods: {
    'notes.read': async ({name}, {call, signal}) => {
      if (!notes.has(name)) throw new MethodError('note_missing', `No note ${name}`);
      return notes.get(name);
    },
  },
  onEvent: ({name, from, data}) => {},
});
await runtime.publish('notes.changed', {name});
await runtime.closed;
```

- A method gets the input and `{id, call, signal, stdin(), stdout()}`. `signal` aborts when the call is cancelled or the controller closes the channel.
- A `MethodError` reaches the caller with its code, message and data. The caller learns only `internal` about any other error, so that no message leaks a secret; `onError(error, method)` gets the error itself. pappai accepts no code that starts with `pappai.` from a method, so the prefix is dropped.
- `runtime.call(node, method, input, options)`, `me`, `publish` and `setSecret` act as the APP.
- `runtime.subscribe([{id, node, events}])` replaces the subscriptions of the handler (`handler.subscriptions.set`). They last until the APP stops, so set them at every start.
- `runtime.update({features, handlers})` adds methods and events while the APP runs, `null` removes one. They stay until the APP stops, also after the process has ended. `fallback(method)` of `createRuntime` finds the function of a method that is not in `methods`. `runtime.help(node, {features, schema, doc})` reads a catalog, also the APP's own.
- `runtime.sleep()` announces the end of an idle process (`handler.sleep`) and resolves when the calls it has accepted are answered. Then exit: the next call or event starts a new process. `runtime.active` counts the calls in work.
- An answer over 16 MiB fails with `result_too_large`: send large data to `stdout()` or to a file.
- `connectApp()` gives the same `call` to a process that is not the persistent handler, such as a terminal method.

## Leases named by ID

A method that takes the ID of a lasting lease must check that the lease is its caller's. Otherwise anybody could name a lease that someone else gave to the APP.

```js
import { checkLease } from '@flinbein/pappai-agent-kit/lease';

await checkLease(runtime, {lease: input.lease, call, self: appId, delegate: true});
```

It requires that the caller is the lessor and the APP a holder. Any other lease, one that does not exist included, fails with `permission_denied`. A suspended one fails with `lease_suspended`, and with `delegate: true` one that may not be passed on fails with `lease_delegate`.

## Files of a lease

```js
import { leaseFiles } from '@flinbein/pappai-agent-kit/files';

const files = await leaseFiles(call.lent);
try {
  await files.check('/workspace/out.png');
  await files.write('/workspace/out.png', await draw(await files.read('/workspace/in.png', {limit: 20 * 2 ** 20})));
} finally { files.close(); }
```

`leaseFiles` takes a lease for one call or a lasting one. `read` and `write` take files of any size; `read` follows links and refuses anything that is not a file, such as a device. `check` fails if `write` would, so use it before long work. In `/tmp` it makes an empty file for a moment, because a `/tmp` that is not lent takes files and loses them. For new files whose names you choose, `checkFolder(path)` asks the same about a folder that may not exist yet, `mkdir(path)` makes it, and `create(path, data)` never replaces a file (`file_exists`). Errors are `MethodError`s that name the path.

## Sessions and their owners

`SessionIndex` keeps which session works through which lease and who gave it (`lessor`). `agent.session.*` and the events of a session are only for its owner: `callersOf(call)` names everybody in whose name a method is called, and `visible(row, {callers})` throws the same error for a foreign session and for a missing one. A session without a lease is unbound: it works only in a terminal, with what the window lends. Call `learnLessors(runtime, index)` before anything is published: an index of an older version does not know the owners.

## Sessions between APPs

`agent.session.export` writes a session as JSON lines and `agent.session.import` makes a new one from them. The first line is `{"v": 1, "format", "agent", "title", "turns"}` and the last `{"end": true}`; without it nothing is imported. An agent has a format of its own that loses little, and all share `history`:

```json
{"type": "turn", "time": 1798693453861}
{"type": "user", "text": "Fix the test"}
{"type": "tool", "name": "Bash", "input": "{\"command\":\"npm test\"}", "output": "1 failed", "failed": true}
{"type": "assistant", "text": "It expects another date."}
{"type": "summary", "text": "What was before a compaction"}
```

`createAgent` serves the methods for a backend that has `transfer` and `sessions.import()`; their form is described in `src/agent.mjs`. Lines come from whoever calls the import, so a backend takes only what it knows: `asHistory(line)` checks one line of a history. Messages of a system or a developer have no place there, because the instructions belong to the new APP. An import must keep nothing before the lines have ended without an error, and `fileLines(rows, limit)` counts what it writes. A generator that nobody has begun closes nothing, so `read()` of a backend returns `closing(lines, close)`.

`chooseFormat` finds the best format that one APP gives and another takes, and `callStreams` calls a method with `stdin` and `stdout` for an APP that moves sessions itself.

## Terminals

pappai starts a process for each call on a terminal, while the sessions are in the persistent process of the APP. The first shows a form with the sessions, the account, the connections and the settings. It asks the second over a socket in the `/tmp` of the APP, also what to run, and runs that on the terminal of the caller. When the program ends, the form comes back.

```js
import { serveTerminals, terminalHandler, terminalProcess } from '@flinbein/pappai-agent-kit/terminal';

// The manifest: a handler for the methods with streams: {terminal: 'required'}.
handlers.terminal = terminalHandler(node, '/app/terminal.mjs');
Object.assign(features, agentFeatures({title: 'Codex', terminal: {name: 'codex.terminal', handler: 'terminal'}}));
// The persistent process. createAgent() has openTerminal.
const terminals = await serveTerminals({agent});
// /app/terminal.mjs is only this:
await terminalProcess();
```

The form needs Node 26.4 or newer and `@flinbein/pappai-tui` as a dependency of the APP.

`agentFeatures` adds the method of the APP and `account.terminal`, with which a profile opens a window of the main APP. The backend of `createAgent` opens the program: `openTerminal({row, access, lent?, cwd?})` gives `{command, args, warnings?, ended?, close()}`. `lent` is the lease of the window and comes only for a session without a lease of its own, `cwd` is its folder when that was chosen. `close()` is called when the program has ended or the call is gone; when `ended` settles, the program is interrupted. `{{TERM}}` in `args` becomes `xterm-sixel` for a terminal that shows SIXEL images, otherwise the name that the terminal has; `{{KITTY}}` becomes `1` for a terminal with the images of kitty, otherwise nothing.

With `provider.exclusive` a session is either at work through the methods or open in one window, as the program of Claude Code needs it. `session.get` then has `window: true` while it is open. Opening answers `agent.session_in_use`, or `agent.busy` with `{turn}`, and the form offers to wait for the end of the turn or to interrupt it. Without it both work at once, as with Codex.

For the page Account the backend gives `account: {signIn, status(), start(), cancel(), logout()}`. `start()` returns `{url, userCode, expiresAt}`; `signIn` is the same while the sign-in waits, `{error}` after one that failed and `null` otherwise. `models()` gives `[{id, name, description?, efforts, defaultEffort?, isDefault?}]` for `agent.models` and the page Settings; without it the names are typed.

The page Import brings a session of another APP. The persistent process does it (`src/source.mjs`), because the form has no connection to other nodes: it reads the other APP through the lease of the window, so with the rights of the caller, and gives the stream to its own `agent.session.import`; a profile passes it to `account.session.import` with `windowLease`. `sessions.import()` of the backend then gets `lent` and must not keep it, because no window has the session open yet. The end of the call cuts the import.

An account whose provider signs in with a program of its own has `open()` in place of `start()` and `cancel()`. It gives `{command, args, close?()}`, and the form runs it on the terminal of the person.

### Several accounts

`Accounts` keeps the sign-ins of one APP, of which one is in use, and `Gate` holds new turns during a switch:

```js
const gate = new Gate({turns: () => sessions.turns});
const accounts = new Accounts({file, root, gate, status, signIn, logout, use, interrupt});

// What begins a turn. The wait is outside of the attempt, so it holds no queue.
send = (session, message, signal) => gate.pass(() => queue(session, () => gate.enter(() => begin(session, message))), {key: session, signal});
```

- `gate.enter` answers `WAIT` while a switch waits, and `gate.pass` then tries again after it. Call `gate.changed()` when a turn has ended, and `gate.drop(session)` when a session is interrupted or deleted. Whoever waits four minutes gets `agent.busy`.
- A message to a running turn, and what a turn does itself, must not go through the gate: the switch waits for that turn.
- `move(from, to)` puts a sign-in in place while the provider does not run, `use(from, to)` while it does. An APP that ended in a switch finishes it with `move` at its next start.
- `file` holds the choice and the last known names. Folders in `root` that it does not name are deleted.

Give the object to `createAgent` as `accounts` of the backend, with `account` as the one in use, set `accounts: true` in `provider`, and add `accountFeatures({name, title, login?, key?})` to the manifest. The page Account then lists the accounts, and the methods `NAME.accounts.*` do the same.

Accounts with a key need `addKey(id, key, {model, effort})`, which checks and stores it, and `keys: true` in `provider`. The file of `Accounts` holds only the last four characters of a key. `use(id, id)` puts a new key of the account in use in place. `accounts.defaults` is the model of that account; `check(id, settings)` may refuse one.

For an APP that can work with another provider, validate with `validateConfig(value, {provider: true})` and pass `provider: true` to `agentFeatures`. `startBackend` gets it as `{provider}`; `backend.reconfigure(provider)` takes other models or another name, and a new address starts the backend again. `createAgent({keyModels})` tells the form what an account with a key could choose from.

The methods `account.*` have the same names in every agent APP, so `account.status` also tells `provider`. A profile that got a lease to the account of another provider refuses it: its state is `wrong_provider`, and the form does not offer it.

The method accepts a lease for the call. A new session then has no lease of its own and works with what the call lends; without it the person chooses a lasting lease. The form sees every session of the APP, of a profile only its own: the right to call the method is the right to all of them, and to the settings and the account of the APP.

## MCP bridge

Agents start MCP servers over stdio and do not restart one that went away. `pappai-mcp-bridge` is such a server over a streaming method of an APP, `mcp.use` of [pappai-app-mcp](https://github.com/flinbein/pappai-app-mcp) by default:

```sh
pappai-mcp-bridge --node MCP_APP --lease LEASE --tools '{"allow": ["search_*"]}'
```

When the connection closes, the bridge opens another one with growing delays and repeats `initialize`. Requests in flight fail and are never sent again, because the server may have carried them out. Requests that arrive meanwhile wait up to 30 seconds. A refusal that cannot pass, such as a missing permission or a revoked lease, ends the bridge with status 1. Its log goes to stderr.

`createBridge` and `pappaiCall` from `@flinbein/pappai-agent-kit/bridge` do the same inside a process.

## MCP servers of a session

`openServers({lease, mcpLease, mcp, pappai, names})` from `@flinbein/pappai-agent-kit/mcp` connects the MCP connections of an APP and, with `pappai`, the tools of pappai through the lease of the session. The agent APP decides how its program reaches them.

- `probe()` connects every connection once, names it after its server and gives `{node, ok, error?}` for the answer of `agent.session.create`. Keep `names` with the session: a server must not change its name.
- `servers` are `{name, node?, upstream}`; `upstream.request(method, params, signal)` gives `{result}` or `{error}`. `upstream.onTools` hears that the tools changed, also after a reconnection.
- `bind(session)` starts the tools of pappai, whose calls carry the tag `session=ID`. `close()` ends everything.
- It asks for `pappai_send_file` and `pappai_request_file`, which need a pappai that knows them.
