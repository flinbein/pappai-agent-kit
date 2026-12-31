import assert from 'node:assert/strict';
import { posix } from 'node:path';
import test from 'node:test';
import { fileAccess } from '../src/files.mjs';
import { OperationError } from '../src/runtime.mjs';

const MB = 2 ** 20;
/** The files.* operations of pappai over a small tree; `refused` paths are outside of the lease. */
function lease(tree = {}, {refused = [], readOnly = [], sealed = [], tmp = []} = {}) {
  const calls = [], fail = code => { throw new OperationError({code, message: code}); };
  const request = async (method, p) => {
    calls.push([method, p.path, p.offset ?? p.mode]);
    if (refused.some(r => p.path.startsWith(r))) fail('pappai.permission_denied');
    const item = tree[p.path];
    if (method === 'files.access') return {mode: p.path.startsWith('/tmp/') ? 'none' : readOnly.some(r => p.path.startsWith(r)) ? 'R' : 'RW', sources: [{}], masked: false};
    if (method === 'files.remove') { delete tree[p.path]; return {}; }
    if (method === 'files.mkdir') { for (let at = p.path; at !== '/'; at = posix.dirname(at)) tree[at] ??= null; return {}; }
    if (method === 'files.write') {
      if (sealed.some(r => p.path.startsWith(r))) fail('pappai.permission_denied');
      // Every operation has a /tmp of its own, with nothing but the lent paths in it.
      if (p.path.startsWith('/tmp/') && !tmp.some(r => p.path.startsWith(r))) return {};
      if (p.mode === 'create' && item !== undefined) fail('pappai.file_exists');
      const data = Buffer.from(p.content, 'base64');
      assert.ok(data.length <= MB);
      tree[p.path] = p.mode === 'append' ? Buffer.concat([item, data]) : data;
      return {};
    }
    if (item === undefined) fail('pappai.not_found');
    if (method === 'files.stat' && typeof item === 'object' && !Buffer.isBuffer(item) && item) return item;
    if (method === 'files.read' && item.target) return request(method, {...p, path: posix.resolve(posix.dirname(p.path), item.target)});
    if (method === 'files.read' && item.endless) return {encoding: 'base64', content: Buffer.alloc(p.length).toString('base64')};
    if (method === 'files.stat') return item === null ? {type: 'directory'} : {type: 'file', size: item.length};
    if (method === 'files.read') return {encoding: 'base64', content: item.subarray(p.offset, p.offset + p.length).toString('base64')};
  };
  return {tree, calls, files: fileAccess(request)};
}
const big = Buffer.alloc(2.5 * MB, 'abc');

test('a file of any size is read in parts', async () => {
  for (const data of [Buffer.alloc(0), Buffer.from('x'), Buffer.alloc(MB, 1), big]) assert.ok((await lease({'/w/a': data}).files.read('/w/a')).equals(data), `${data.length}`);
  await assert.rejects(lease({'/w/a': big}).files.read('/w/a', {limit: MB}), e => e.code === 'invalid_input' && e.message.includes('/w/a'));
});

test('a file of any size is written in parts, over an older one', async () => {
  for (const data of [Buffer.alloc(0), big]) { const l = lease({'/w': null, '/w/a': Buffer.from('older')}); await l.files.write('/w/a', data); assert.ok(l.tree['/w/a'].equals(data)); }
});

test('errors name the path and are answers for the caller', async () => {
  const {files} = lease({'/w': null}, {refused: ['/x']});
  const answers = (code, path) => e => e.name === 'MethodError' && e.code === code && e.message.includes(path);
  await assert.rejects(files.read('/x/a'), answers('permission_denied', '/x/a'));
  await assert.rejects(files.write('/x/a', big), answers('permission_denied', '/x/a'));
  await assert.rejects(files.read('/w/none'), answers('not_found', '/w/none'));
  await assert.rejects(files.read('/w'), answers('invalid_input', '/w'));
  const missing = fileAccess(async () => { throw new OperationError({code: 'pappai.failed', message: 'Cannot launch', data: {reason: 'key_missing', path: '/w/new'}}); });
  await assert.rejects(missing.read('/w/a'), e => answers('not_found', '/w/new')(e) && /lend its folder/.test(e.message));
  const closed = fileAccess(async () => { throw new OperationError({code: 'pappai.lease_suspended', message: 'suspended'}); });
  await assert.rejects(closed.read('/w/a'), answers('pappai.lease_suspended', '/w/a'));
});

test('check() tells before the work whether a file can be written', async () => {
  const {files, calls} = lease({'/w': null, '/w/a': big, '/r': null}, {refused: ['/x'], readOnly: ['/r']});
  await files.check('/w/a'); await files.check('/w/new');
  await assert.rejects(files.check('/x/a'), {code: 'permission_denied'});
  await assert.rejects(files.check('/r/a'), {code: 'permission_denied'});
  await assert.rejects(files.check('/w'), {code: 'invalid_input'});
  await assert.rejects(files.check('/w/no/a'), e => e.code === 'not_found' && e.message.includes('/w/no'));
  assert.ok(calls.every(([method, , mode]) => method !== 'files.write' || mode === 'append'));
});

test('check() tells a lent path in /tmp from the empty /tmp of one operation', async () => {
  const l = lease({'/tmp': null, '/tmp/a': big, '/tmp/b': big, '/tmp/out': null, '/tmp/ro': null}, {sealed: ['/tmp/b', '/tmp/ro'], tmp: ['/tmp/a', '/tmp/out']});
  await l.files.check('/tmp/a'); await l.files.check('/tmp/out/new');
  assert.ok(l.tree['/tmp/a'].equals(big));
  assert.deepEqual(Object.keys(l.tree).sort(), ['/tmp', '/tmp/a', '/tmp/b', '/tmp/out', '/tmp/ro']);
  for (const path of ['/tmp/b', '/tmp/new', '/tmp/ro/new']) await assert.rejects(l.files.check(path), e => e.code === 'permission_denied' && e.message.includes(path), path);
});

test('only a file is read, and never more than the limit', async () => {
  const endless = type => ({type, size: 0, endless: true}), link = target => ({type: 'symlink', size: 1, target});
  const {files, calls} = lease({'/w/zero': endless('other'), '/w/grows': endless('file'), '/w/a': big, '/w/link': link('a'), '/w/far': link('/w/link'), '/w/bad': link('zero'), '/w/loop': link('loop'), '/w/large': link('../w/a')});
  assert.ok((await files.read('/w/far')).equals(big));
  for (const path of ['/w/zero', '/w/bad', '/w/loop']) await assert.rejects(files.read(path, {limit: 3 * MB}), e => e.code === 'invalid_input' && e.message.includes(path), path);
  await assert.rejects(files.read('/w/large', {limit: MB}), {code: 'invalid_input'});
  assert.ok(!calls.some(([method, path]) => method === 'files.read' && path === '/w/zero'));
  await assert.rejects(files.read('/w/grows', {limit: 3 * MB}), {code: 'invalid_input', message: /larger than 3 MB/});
  await assert.rejects(files.check('/w/zero'), {code: 'invalid_input'});
});

test('new files go to a folder that may not exist yet, and replace nothing', async () => {
  const l = lease({'/w': null, '/w/a': big, '/r': null, '/w/link': {type: 'symlink', size: 1, target: 'a'}, '/tmp': null, '/tmp/out': null}, {refused: ['/x'], readOnly: ['/r'], tmp: ['/tmp/out']});
  const before = Object.keys(l.tree);
  for (const path of ['/w', '/w/new/deep', '/tmp/out', '/tmp/out/new']) await l.files.checkFolder(path);
  assert.deepEqual(Object.keys(l.tree), before, 'the check makes nothing');
  for (const path of ['/x/new', '/r/new', '/tmp/other', '/tmp/other/new']) await assert.rejects(l.files.checkFolder(path), e => e.code === 'permission_denied' && e.message.includes(path), path);
  for (const path of ['/w/a', '/w/a/new', '/w/link']) await assert.rejects(l.files.checkFolder(path), {code: 'invalid_input'}, path);
  await l.files.mkdir('/w/new/deep');
  await l.files.create('/w/new/deep/f', big);
  assert.ok(l.tree['/w/new/deep/f'].equals(big));
  await assert.rejects(l.files.create('/w/new/deep/f', Buffer.from('x')), e => e.code === 'file_exists' && e.message.includes('/w/new/deep/f'));
  assert.ok(l.tree['/w/new/deep/f'].equals(big));
});
