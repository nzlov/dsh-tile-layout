import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createTileLineage } from '../src/lineage-view.js';
import { formatTileDuration, formatTileTokens, prepareTileCatalog, readTileCatalog, tileActivityDuration,
  tileCatalogTree, tileLineage, tileLineageMenuPosition, tileTokenTotal } from '../src/lineage.js';

const { ui: english } = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'));
const t = (key, values) => english[key].replace(/\{(\w+)\}/g, (_, field) => values[field]);
const root = { id: 'root', displayTitle: 'Parent' };
const child = (id, parentId) => ({ id, displayTitle: id, origin: 'subagent', parentId });
const projection = (state, entries, error) => ({ state, values: { subagentCatalog: entries }, error });

test('tile lineage orders the root, immediate child, and nested subagent', () => {
  const byId = { root, agent: child('agent', 'root'), nested: child('nested', 'agent') };
  assert.deepEqual(tileLineage(byId, 'root', 'root'), { chain: [{ id: 'root', title: 'Parent' }], incomplete: false });
  assert.deepEqual(tileLineage(byId, 'root', 'agent').chain.map(row => row.id), ['root', 'agent']);
  const { chain, incomplete } = tileLineage(byId, 'root', 'nested');
  assert.equal(incomplete, false);
  assert.deepEqual(chain.map(row => [row.id, row.parentId]), [['root', undefined], ['agent', 'root'], ['nested', 'agent']]);
});

test('tile lineage always retains the saved root when child records or parent IDs are missing', () => {
  for (const byId of [{ root }, { root, agent: child('agent') }, { root, agent: child('agent', 'missing') }]) {
    const { chain, incomplete } = tileLineage(byId, 'root', 'agent');
    assert.equal(incomplete, true);
    assert.deepEqual(chain.map(row => row.id), ['root', 'agent']);
    const parentId = byId.agent?.parentId ?? 'root';
    assert.equal(chain[1].parentId, parentId);
    assert.equal(chain[1].child, true);
  }
  const inherited = Object.create({ agent: child('agent', 'root') });
  assert.equal(tileLineage(inherited, 'root', 'agent').incomplete, true);
});

test('tile lineage stops at the root, self references, and longer cycles', () => {
  const byId = { root: { ...root, parentId: 'agent' }, agent: child('agent', 'agent') };
  assert.deepEqual(tileLineage(byId, 'root', 'agent').chain.map(row => row.id), ['root', 'agent']);
  byId.agent.parentId = 'nested';
  byId.nested = child('nested', 'agent');
  const { chain, incomplete } = tileLineage(byId, 'root', 'agent');
  assert.equal(incomplete, true);
  assert.deepEqual(chain.map(row => [row.id, row.parentId]), [['root', undefined], ['nested', 'root'], ['agent', 'nested']]);
  byId.agent.parentId = 'root';
  assert.deepEqual(tileLineage(byId, 'root', 'agent').chain.map(row => row.id), ['root', 'agent']);
});

const renderTileLineage = createTileLineage({
  createElement: (type, props, ...children) => ({ type, props, children: children.flat().filter(Boolean) }),
  useEffect: () => {},
}, undefined, {});

function renderWorkspaceLineage(displayedId, workspaces, navigate = assert.fail) {
  const byId = {
    root: { ...root, cwd: '/projects/core' },
    agent: child('agent', 'root'),
    nested: child('nested', 'agent'),
  };
  const workspaceOf = new Map(workspaces.flatMap(workspace => workspace.sessionIds.map(id => [id, workspace])));
  return renderTileLineage({ sessionId: 'root', displayedId, useSessions: select => select({ byId }),
    workspaceOf, title: byId[displayedId]?.displayTitle, navigate, t });
}

test('a root session displays its workspace and one separator before the heading without navigation affordances', () => {
  const view = renderWorkspaceLineage('root', [{ workspaceId: 'core', title: 'Core project', sessionIds: ['root'] }]);
  assert.equal(view.type, 'nav');
  const [prefix, heading] = view.children;
  assert.deepEqual(prefix, {
    type: 'span',
    props: { className: 'dsh-st-lineage-workspace' },
    children: [
      { type: 'span', props: { className: 'dsh-st-lineage-title', title: 'Core project' }, children: ['Core project'] },
      { type: 'span', props: { className: 'dsh-st-lineage-separator', 'aria-hidden': true }, children: ['/'] },
    ],
  });
  assert.equal(heading.type, 'h2');
  assert.deepEqual(heading.children, ['Parent']);
});

test('child and nested sessions use the nearest workspace membership and keep ancestor navigation available', () => {
  const core = { workspaceId: 'core', title: 'Core project', sessionIds: ['root'] };
  const review = { workspaceId: 'review', title: 'Review project', sessionIds: ['agent'] };
  const reviewNested = { workspaceId: 'nested', title: 'Nested project', sessionIds: ['nested'] };
  const prefix = view => view.children[0].children[0].props.title;
  assert.equal(prefix(renderWorkspaceLineage('agent', [core])), 'Core project');
  assert.equal(prefix(renderWorkspaceLineage('nested', [core])), 'Core project');
  assert.equal(prefix(renderWorkspaceLineage('nested', [core, review])), 'Review project');
  assert.equal(prefix(renderWorkspaceLineage('nested', [core, review, reviewNested])), 'Nested project');
  assert.equal(prefix(renderWorkspaceLineage('unlisted-child', [core])), 'Core project');
  const opened = [];
  const view = renderWorkspaceLineage('nested', [core], id => opened.push(id));
  const [, parent, middle, nested] = view.children;
  assert.equal(parent.children[0].type, 'button');
  parent.children[0].props.onClick();
  assert.deepEqual(opened, ['root']);
  assert.equal(middle.children[0].children[1].props.segment.id, 'agent');
  assert.equal(nested.children[1].props.segment.id, 'nested');
});

test('missing workspace membership or title omits the prefix and its separator', () => {
  const sameFolder = { workspaceId: 'core', path: '/projects/core', title: 'Core project', sessionIds: ['other'] };
  const rootView = renderWorkspaceLineage('root', [sameFolder]);
  assert.deepEqual(rootView, { type: 'h2', props: { title: 'Parent' }, children: ['Parent'] });
  const blankName = { workspaceId: 'blank', title: '  ', sessionIds: ['root', 'agent'] };
  const childView = renderWorkspaceLineage('agent', [blankName]);
  assert.equal(childView.children.length, 2);
  assert.equal(childView.children[0].children[0].type, 'button');
  assert.deepEqual(childView.children[1].children[0].children, ['/']);
});

test('catalog trees use direct membership, live status, and labels', () => {
  const projectionsBySession = {
    root: projection('ready', [
      { id: 'agent', mode: 'continuable', label: 'Planner', name: 'planner' },
      { id: 'external', mode: 'external', name: 'External' },
      { id: 'idle', mode: 'one-shot' },
      { id: 'agent', mode: 'continuable' },
    ]),
    agent: projection('ready', [{ id: 'nested', mode: 'continuable', name: 'nested name' }, { id: 'root', mode: 'continuable' }]),
    nested: projection('ready', [{ id: 'agent', mode: 'continuable' }]),
    external: projection('ready', [{ id: 'never', mode: 'continuable' }]),
  };
  const byId = {
    root, agent: { ...child('agent', 'root'), running: false },
    nested: { ...child('nested', 'agent'), displayTitle: 'Nested title', running: true,
      projectionValues: { subagentTiming: { lastTurnCompleted: true } } },
    external: { running: true },
  };
  const statuses = new Map([['agent', { running: true }], ['nested', { running: false }]]);
  const snapshot = { projectionsBySession, byId };
  const collapsed = tileCatalogTree(snapshot, statuses, 'root', new Set());
  const tree = tileCatalogTree(snapshot, statuses, 'root', new Set(['agent', 'nested', 'external']));
  assert.equal(collapsed.nodes[0].branch, null);
  assert.deepEqual(tree.nodes.map(node => [node.id, node.title, node.status, node.expandable]), [
    ['agent', 'Planner', 'ongoing', true], ['external', 'External', 'idle', false],
    ['idle', 'idle', 'idle', false],
  ]);
  const [agent, external, idle] = tree.nodes;
  assert.equal(agent.detail, 'planner');
  assert.equal(external.external, true);
  assert.equal(idle.detail, 'idle');
  assert.deepEqual(agent.branch.nodes.map(node => [node.id, node.parentId, node.title, node.status, node.expandable]), [
    ['nested', 'agent', 'Nested title', 'done', false],
  ]);
});

test('migration-required catalogs with cached entries are ready and can be expanded', () => {
  const agent = { id: 'agent', mode: 'continuable' };
  const nested = { id: 'nested', mode: 'continuable' };
  const snapshot = {
    byId: { agent: { formatStatus: 'migration-required' } },
    projectionsBySession: {
      root: projection('migration-required', [agent]),
      agent: projection('migration-required', [nested]),
      nested: projection('migration-required', []),
    },
  };
  const tree = tileCatalogTree(snapshot, undefined, 'root', new Set(['agent']));
  assert.equal(tree.state, 'ready');
  assert.deepEqual(tree.entries, [agent]);
  assert.equal(tree.nodes[0].expandable, true);
  assert.equal(tree.nodes[0].childState, 'ready');
  assert.equal(tree.nodes[0].branch.state, 'ready');
  assert.deepEqual(tree.nodes[0].branch.nodes.map(node => [node.id, node.childState, node.expandable]), [
    ['nested', 'ready', false],
  ]);
});

test('migration-required catalogs without cached entries keep the migration notice', () => {
  const snapshot = {
    byId: {},
    projectionsBySession: {
      root: projection('ready', [{ id: 'older', mode: 'continuable' }]),
      older: projection('migration-required'),
    },
  };
  const [older] = tileCatalogTree(snapshot, undefined, 'root', new Set(['older'])).nodes;
  assert.equal(older.childState, 'migration-required');
  assert.equal(older.expandable, false);
  assert.equal(older.branch, null);
  const catalog = tileCatalogTree(snapshot, undefined, 'older', new Set());
  assert.equal(catalog.state, 'migration-required');
  assert.deepEqual(catalog.nodes, []);
});

test('catalog state distinguishes cached, loading, empty, error, and migration-required projections', () => {
  const failure = { message: 'Offline' };
  const byId = { older: { formatStatus: 'migration-required' } };
  const projectionsBySession = {
    pending: projection('loading'),
    empty: projection('ready'),
    cached: projection('idle', [{ id: 'a', mode: 'continuable' }]),
    failed: projection('error', undefined, failure),
  };
  const snapshot = { byId, projectionsBySession };
  assert.deepEqual(['unknown', 'pending', 'empty', 'cached', 'failed', 'older']
    .map(id => readTileCatalog(snapshot, id).state), ['idle', 'loading', 'ready', 'ready', 'error', 'migration-required']);
  assert.equal(readTileCatalog(snapshot, 'empty').entries.length, 0);
  assert.strictEqual(readTileCatalog(snapshot, 'failed').error, failure);
});

test('activation and retry refresh the parent and only its directly available local children', async () => {
  const calls = [];
  const byId = { migrate: { formatStatus: 'migration-required' } };
  const projectionsBySession = {
    failed: projection('error'),
    cached: projection('migration-required', [{ id: 'deferred', mode: 'continuable' }]),
  };
  const sessions = {
    list: { getSnapshot: () => ({ byId, projectionsBySession }) },
    async refreshProjections(id) {
      calls.push(id);
      if (id === 'root') {
        projectionsBySession.root = projection('ready', [
          { id: 'agent', mode: 'continuable' }, { id: 'agent', mode: 'continuable' },
          { id: 'external', mode: 'external' }, { id: 'migrate', mode: 'continuable' },
          { id: 'cached', mode: 'continuable' }, { id: 'failed', mode: 'unknown' },
        ]);
      } else if (id === 'agent') {
        projectionsBySession.agent = projection('ready', [{ id: 'nested', mode: 'one-shot' }]);
      }
    },
  };
  await prepareTileCatalog(sessions, 'root');
  assert.deepEqual(calls, ['root', 'agent']);
  await prepareTileCatalog(sessions, 'agent');
  assert.deepEqual(calls, ['root', 'agent', 'agent', 'nested']);
  await prepareTileCatalog(sessions, 'cached');
  assert.deepEqual(calls, ['root', 'agent', 'agent', 'nested', 'cached']);
  await prepareTileCatalog(sessions, 'failed');
  assert.equal(calls.at(-1), 'failed');
});

test('tokens sum all usage buckets and format quantities at the native scales', () => {
  assert.equal(tileTokenTotal(), undefined);
  const usage = { uncachedInputTokens: 1000, outputTokens: 250, cacheReadTokens: 150, cacheWriteTokens: 25 };
  assert.equal(tileTokenTotal(usage), 1425);
  assert.deepEqual([0, 999, 1000, 1425, 112300, 1250000].map(formatTileTokens),
    ['0', '999', '1K', '1.4K', '112K', '1.3M']);
});

test('running durations tick from active start and inactive durations use the saved bound', () => {
  const timing = { settledMs: 1400, active: { since: 2000, through: 3200 } };
  assert.equal(tileActivityDuration(undefined, 'idle', 20000), undefined);
  assert.equal(tileActivityDuration({ settledMs: 3300 }, 'idle', 20000), 3300);
  assert.equal(tileActivityDuration(timing, 'ongoing', 20000), 19400);
  assert.equal(tileActivityDuration(timing, 'idle', 20000), 2600);
  assert.equal(tileActivityDuration(timing, 'ongoing', 1000), 1400);
  const day = 86400000;
  assert.deepEqual([0, 4399, 61200, 3662000, day, day + 3600000, 30 * day, 32 * day, 365 * day, 400 * day]
    .map(ms => formatTileDuration(ms, t)),
  ['0s', '4s', '1m 01s', '1h 01m 02s', '1d', '1d 1h', '~1mo', '~1mo 2d', '~1y', '~1y 1mo']);
  assert.equal(formatTileDuration(34 * day + 3662000, t, true), '34d 01h 01m 02s');
});

test('the portal opens below when possible, flips above, and clamps narrow or short viewports', () => {
  const menu = { width: 360, height: 300 };
  const viewport = { width: 800, height: 600 };
  assert.deepEqual(tileLineageMenuPosition({ left: 98, top: 50, bottom: 78 }, menu, viewport), { left: 98, top: 83 });
  assert.deepEqual(tileLineageMenuPosition({ left: 670, top: 530, bottom: 558 }, menu, viewport), { left: 424, top: 225 });
  assert.deepEqual(tileLineageMenuPosition({ left: -4, top: 180, bottom: 205 },
    { width: 288, height: 300 }, { width: 320, height: 440 }), { left: 16, top: 124 });
});
