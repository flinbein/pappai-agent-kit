# pappai-agent-kit

Building blocks for [pappai](https://github.com/flinbein/pappai) APPs that run or serve agents.

- [`runtime`](#runtime): the process of a persistent handler.
- [`lease`](#leases-named-by-id): checks a lease that a caller names by its ID.
- [`files`](#files-of-a-lease): reads and writes files with the rights of a lease.
- [`terminal`](#terminals): methods that run a program on the caller's terminal.
- [`bridge`](#mcp-bridge): an MCP server for an agent over a streaming method, which reconnects.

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

`leaseFiles` takes a lease for one call or a lasting one. `read` and `write` take files of any size; `read` follows links and refuses anything that is not a file, such as a device. `check` fails if `write` would, so use it before long work. In `/tmp` it makes an empty file for a moment, because a `/tmp` that is not lent takes files and loses them. Errors are `MethodError`s that name the path.

## Sessions and their owners

`SessionIndex` keeps which session works through which lease and who gave it (`lessor`). `agent.session.*` and the events of a session are only for its owner: `callersOf(call)` names everybody in whose name a method is called, and `visible(row, {callers})` throws the same error for a foreign session and for a missing one. A session without a lease is unbound: it works only in a terminal, with what the window lends. Call `learnLessors(runtime, index)` before anything is published: an index of an older version does not know the owners.

## Terminals

pappai starts a process for each call on a terminal, while the sessions are in the persistent process of the APP. The first asks the second what to run, over a socket in the `/tmp` of the APP.

```js
import { serveTerminals, terminalHandler, terminalProcess } from '@flinbein/pappai-agent-kit/terminal';

// The manifest: a handler for the methods with streams: {terminal: 'required'}.
handlers.terminal = terminalHandler(node, '/app/terminal.mjs');
// The persistent process: agent.openTerminal gives {command, args, warnings?, ended?, close()}.
const terminals = await serveTerminals({agent});
// /app/terminal.mjs is only this:
await terminalProcess();
```

The program runs on the terminal of the caller, and `close()` is called when it has ended or the call is gone. `{{TERM}}` in `args` becomes `xterm-sixel` for a terminal that shows images, otherwise the name that the terminal has. `agentFeatures({terminal: 'terminal'})` adds `agent.terminal` and `account.terminal`; the backend opens the program with `openTerminal({row, access})`.

## MCP bridge

Agents start MCP servers over stdio and do not restart one that went away. `pappai-mcp-bridge` is such a server over a streaming method of an APP, `mcp.use` of [pappai-app-mcp](https://github.com/flinbein/pappai-app-mcp) by default:

```sh
pappai-mcp-bridge --node MCP_APP --lease LEASE --tools '{"allow": ["search_*"]}'
```

When the connection closes, the bridge opens another one with growing delays and repeats `initialize`. Requests in flight fail and are never sent again, because the server may have carried them out. Requests that arrive meanwhile wait up to 30 seconds. A refusal that cannot pass, such as a missing permission or a revoked lease, ends the bridge with status 1. Its log goes to stderr.

`createBridge` and `pappaiCall` from `@flinbein/pappai-agent-kit/bridge` do the same inside a process.
