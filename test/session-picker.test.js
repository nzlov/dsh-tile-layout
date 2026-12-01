import assert from 'node:assert/strict';
import test from 'node:test';
import { filterSessionPickerChoices, sessionPickerChoices } from '../src/state.js';

const byId = {
  active: { displayTitle: 'Refactor Sidebar', running: false, cwd: '/work/ui' },
  waiting: { displayTitle: 'Review Sidebar', running: true },
  idle: { displayTitle: 'Refactor CLI', running: true },
  unassigned: { displayTitle: 'Refactor Script', running: false, cwd: '/tmp/scripts' },
  blank: { displayTitle: 'New session', blank: true, running: false },
};
const workspaces = new Map([
  ['active', { workspaceId: 'ui', title: 'Harness', path: '/work/ui' }],
  ['waiting', { workspaceId: 'ui', title: 'Harness', path: '/work/ui' }],
  ['idle', { workspaceId: 'cli', title: 'Harness', path: '/work/cli' }],
]);
const statuses = new Map([
  ['active', { running: true }],
  ['waiting', { running: true, pendingInteraction: { kind: 'permission' } }],
  ['idle', { running: false }],
]);
const choices = sessionPickerChoices(['tile:missing'], { 'tile:missing': 'missing' },
  Object.keys(byId), byId, new Set(), true);
const match = filters => filterSessionPickerChoices(choices, {
  byId, workspaceOf: workspaces, statuses, query: '', project: '', runStatus: '',
  untitled: 'Untitled', ...filters,
}).map(({ sessionId, status }) => [sessionId, status]);

test('picker prefers live running and pending interaction facts and retains unknown selected rows', () => {
  assert.deepEqual(match(), [
    ['missing', 'unknown'], ['active', 'running'], ['waiting', 'waiting'],
    ['idle', 'idle'], ['unassigned', 'idle'],
  ]);
  assert.deepEqual(match({ statuses: undefined, runStatus: 'running' }), [['waiting', 'running'], ['idle', 'running']]);
});

test('search, project identity and status combine without changing row order', () => {
  assert.deepEqual(match({ query: '  REFACTOR ', project: 'workspace:ui', runStatus: 'running' }), [['active', 'running']]);
  assert.deepEqual(match({ query: '/WORK/CLI', project: 'workspace:cli' }), [['idle', 'idle']]);
  assert.deepEqual(match({ query: 'sidebar harness', runStatus: 'running' }), [['active', 'running']]);
  assert.deepEqual(match({ query: 'Harness', project: 'workspace:ui', runStatus: 'waiting' }), [['waiting', 'waiting']]);
  assert.deepEqual(match({ query: 'scripts', project: 'unassigned', runStatus: 'idle' }), [['unassigned', 'idle']]);
  assert.deepEqual(match({ query: 'sidebar', project: 'workspace:ui', runStatus: 'idle' }), []);
});
