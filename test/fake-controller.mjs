// The controller's side of a persistent handler: the channel (descriptor 3) and rpc.sock for the streams of a call.
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { readLines } from '../src/lines.mjs';

export async function fakeController(t, answer = () => ({})) {
  const [channel, mine] = duplexPair();
  const lines = [], waiting = [];
  const push = m => { lines.push(m); for (const w of waiting.splice(0)) w(); };
  readLines(mine, line => {
    const m = JSON.parse(line);
    push(m);
    if (m.method && m.id !== undefined) Promise.resolve().then(() => answer(m.method, m.params))
      .then(result => send({id: m.id, result}), error => send({id: m.id, error: {code: error.code, message: error.message}}));
  });
  const send = m => mine.write(JSON.stringify(m) + '\n');
  const streams = [];
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\pappai-kit-${process.pid}-${Math.random().toString(36).slice(2)}`
    : join(mkdtempSync(join(tmpdir(), 'pappai-kit-')), 'rpc.sock');
  const server = createServer(socket => {
    socket.on('error', () => {});
    const stream = {socket, head: null, text: ''};
    streams.push(stream);
    let buffer = '';
    socket.on('data', d => {
      buffer += d;
      if (!stream.head && buffer.includes('\n')) { stream.head = JSON.parse(buffer.slice(0, buffer.indexOf('\n'))); buffer = buffer.slice(buffer.indexOf('\n') + 1); }
      if (stream.head) { stream.text += buffer; buffer = ''; }
    });
  }).listen(socketPath);
  await once(server, 'listening');
  t.after(() => { for (const s of streams) s.socket.destroy(); server.close(); mine.destroy(); channel.destroy(); });
  const until = async find => { for (;;) { const m = lines.find(find); if (m) return m; await new Promise(r => waiting.push(r)); } };
  return {channel, socketPath, lines, streams, send, end: () => mine.end(),
    call: (id, method, input = {}, call = {}) => send({id, method, params: {input, call: {id, from: 'CALLER', ...call}}}),
    reply: id => until(m => m.id === id && !m.method), request: method => until(m => m.method === method)};
}
export const settle = () => new Promise(r => setTimeout(r, 30));
