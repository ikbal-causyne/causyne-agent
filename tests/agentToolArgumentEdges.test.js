import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAndNormalizeToolArgs } from '../src/agent/toolArgValidator.js';

test('tool search requires at least one meaningful string selector', () => {
  for (const args of [{ query: [null, false, 7, {}] }, { names: [' ', null] }, { query: [Object.create(null)] }]) {
    assert.match(validateAndNormalizeToolArgs('tool_search', args), /Missing required/);
  }
  assert.equal(validateAndNormalizeToolArgs('tool_search', { query: ['browser'] }), null);
  assert.equal(validateAndNormalizeToolArgs('tool_search', { names: ['fs_read'] }), null);
  assert.equal(validateAndNormalizeToolArgs('tool_search', { pack: 'core' }), null);
});

test('background commands and edit paths reject embedded null bytes', () => {
  assert.match(validateAndNormalizeToolArgs('task_bg', { action: 'start', command: 'echo\0bad' }), /command/);
  assert.match(validateAndNormalizeToolArgs('task.bg', { action: 'start', command: 'echo\0bad' }), /command/);
  assert.match(validateAndNormalizeToolArgs('fs_edit', { path: 'bad\0path', edits: [{}] }), /path/);
  assert.match(validateAndNormalizeToolArgs('MultiEdit', { file_path: 'bad\0path', edits: [{}] }), /file_path/);
  assert.equal(validateAndNormalizeToolArgs('task_bg', { action: 'start', command: 'echo ok' }), null);
  assert.equal(validateAndNormalizeToolArgs('fs_edit', { path: 'valid.txt', edits: [{}] }), null);
});
