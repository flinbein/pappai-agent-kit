# pappai-agent-kit

Building blocks for [pappai](https://github.com/flinbein/pappai) APPs that run or serve agents.

- [`runtime`](#runtime): the process of a persistent handler.
- [`lease`](#leases-named-by-id): checks a lease that a caller names by its ID.
- [`files`](#files-of-a-lease): reads and writes files with the rights of a lease.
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

`leaseFiles` takes a lease for one call or a lasting one. `read` and `write` take files of any size. `check` fails if `write` would, so use it before long work. Errors are `MethodError`s that name the path.

## MCP bridge

Agents start MCP servers over stdio and do not restart one that went away. `pappai-mcp-bridge` is such a server over a streaming method of an APP, `mcp.use` of [pappai-app-mcp](https://github.com/flinbein/pappai-app-mcp) by default:

```sh
pappai-mcp-bridge --node MCP_APP --lease LEASE --tools '{"allow": ["search_*"]}'
```

When the connection closes, the bridge opens another one with growing delays and repeats `initialize`. Requests in flight fail and are never sent again, because the server may have carried them out. Requests that arrive meanwhile wait up to 30 seconds. A refusal that cannot pass, such as a missing permission or a revoked lease, ends the bridge with status 1. Its log goes to stderr.

`createBridge` and `pappaiCall` from `@flinbein/pappai-agent-kit/bridge` do the same inside a process.
