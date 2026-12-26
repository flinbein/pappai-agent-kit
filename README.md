# pappai-agent-kit

Building blocks for [pappai](https://github.com/flinbein/pappai) APPs that run or serve agents.

- [`runtime`](#runtime): the process of a persistent handler.
- [`lease`](#leases-named-by-id): checks a lease that a caller names by its ID.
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
- A `MethodError` reaches the caller with its code, message and data. The caller learns only `internal` about any other error, so that no message leaks a secret; `onError(error, method)` gets the error itself.
- `runtime.call(node, method, input, options)`, `me`, `publish` and `setSecret` act as the APP.
- `connectApp()` gives the same `call` to a process that is not the persistent handler, such as a terminal method.
