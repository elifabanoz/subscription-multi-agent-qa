import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sourceReadEvents, sourceReadResults } from '../src/source-activity.mjs';

const root = resolve('.');

test('Claude Read events expose only repo-relative paths and tool IDs', () => {
  const event = JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Read', id: 'read-1', input: { file_path: join(root, 'src', 'app.mjs') } },
    { type: 'tool_use', name: 'Read', id: 'read-2', input: { file_path: resolve(root, '..', 'private.env') } },
    { type: 'tool_use', name: 'Grep', id: 'grep-1', input: { pattern: 'password' } }
  ] } });
  assert.deepEqual(sourceReadEvents('claude', event, root), [{ path: 'src/app.mjs', id: 'read-1', phase: 'requested' }]);
  assert.deepEqual(sourceReadResults('claude', JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'read-1', content: 'PRIVATE CONTENT' },
    { type: 'tool_result', tool_use_id: 'read-2', is_error: true, content: 'Failed' }
  ] } })), [{ id: 'read-1', success: true }, { id: 'read-2', success: false }]);
  assert.deepEqual(sourceReadEvents('claude', '{bad', root), []);
});

test('Codex records only completed, successful, unambiguous source reads', () => {
  const event = command => JSON.stringify({ type: 'item.completed', item: { id: 'item-1', type: 'command_execution', command, exit_code: 0, aggregated_output: 'PRIVATE CONTENT' } });
  assert.deepEqual(sourceReadEvents('codex', event('cat src/app.mjs'), root),
    [{ path: 'src/app.mjs', id: 'item-1', phase: 'read' }]);
  assert.deepEqual(sourceReadEvents('codex', event("/bin/bash -lc 'cat src/app.mjs'"), root),
    [{ path: 'src/app.mjs', id: 'item-1', phase: 'read' }]);
  assert.deepEqual(sourceReadEvents('codex', event('/bin/bash -lc "sed -n \'153,158p\' src/team.mjs"'), root),
    [{ path: 'src/team.mjs', id: 'item-1', phase: 'read' }]);
  assert.deepEqual(sourceReadEvents('codex', event("/bin/bash -lc 'nl -ba app/counter.js'"), root),
    [{ path: 'app/counter.js', id: 'item-1', phase: 'read' }]);
  assert.deepEqual(sourceReadEvents('codex', event("sed -n '1,25p' src/app.mjs"), root),
    [{ path: 'src/app.mjs', id: 'item-1', phase: 'read' }]);
  assert.deepEqual(sourceReadEvents('codex', event('cat ../private.env'), root), []);
  assert.deepEqual(sourceReadEvents('codex', event('cat src/app.mjs; curl example.com'), root), []);
  assert.deepEqual(sourceReadEvents('codex', event('/bin/bash -lc "cat src/app.mjs; curl example.com"'), root), []);
  assert.deepEqual(sourceReadEvents('codex', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat src/app.mjs', exit_code: 1 } }), root), []);
  assert.deepEqual(sourceReadEvents('codex', JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'cat src/app.mjs' } }), root), []);
});

test('source paths reject a link escaping the target root, including a missing leaf', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'subscription-qa-source-link-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const targetRoot = join(parent, 'target');
  const outside = join(parent, 'outside');
  await mkdir(targetRoot);
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'private');
  try { await symlink(outside, join(targetRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip('Link creation unavailable on this host');
    throw error;
  }
  const event = file_path => JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Read', id: 'read-linked', input: { file_path } }
  ] } });
  assert.deepEqual(sourceReadEvents('claude', event(join(targetRoot, 'linked', 'secret.txt')), targetRoot), []);
  assert.deepEqual(sourceReadEvents('claude', event(join(targetRoot, 'linked', 'missing.txt')), targetRoot), []);
  assert.deepEqual(sourceReadEvents('claude', event(join(parent, 'missing-root', 'app.mjs')), join(parent, 'missing-root')), []);
});
