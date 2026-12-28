import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { bridgeTileSlots, createTileHostCompat, installTileCommandsList, tileResourceSessionId } from '../src/host-compat.js';
import { STORAGE_KEY } from '../src/state.js';
import { observeTileRightbar } from '../src/native-pane.js';

function makeSlots(children = { 'tileLayout.pane': { kind: 'single', scope: 'session' } }) {
  const component = () => {};
  const entry = { component, children };
  const entries = new Map([
    ['tileLayout.session', [{ component: () => {}, children: {} }, entry]],
    ['conversation.header', [{}]], ['rightbar.session', [{}]],
  ]);
  return { component, entry, slots: { entriesOfSlot: key => entries.get(key) ?? [] } };
}

function compatFixture({ lateRightbar = false, sessions, localStorage } = {}) {
  class Sidebar {
    adopted = new Map();
    calls = [];
    openResource(...args) { this.calls.push(['globalResource', ...args]); }
    openTab(...args) { this.calls.push(['globalTab', ...args]); }
    openResourceIn(...args) { this.calls.push(['resource', ...args]); }
    openTabIn(...args) {
      this.calls.push(['tab', ...args]);
      const [sessionId, kind, options] = args;
      const terminalId = options?.params?.terminalId;
      const layout = this.adopted.get(sessionId)?.store.getSnapshot().bySession[sessionId].layout;
      if (kind === 'terminal' && terminalId && layout?.tabs) {
        layout.expanded = true;
        const id = `tab-${terminalId}`;
        layout.tabs[id] = { id, kind, contentId: `content-${terminalId}` };
      }
    }
  }
  class Workspace {
    calls = [];
    openSession(...args) { this.calls.push(['globalSession', ...args]); }
    openWorkspace(...args) { this.calls.push(['globalWorkspace', ...args]); }
    connectWorkspace() {}
  }
  const sidebar = new Sidebar();
  const workspace = new Workspace();
  const { slots, component } = makeSlots();
  let panel = 'tile';
  const doc = new EventTarget();
  let triggers = [];
  doc.querySelectorAll = () => triggers;
  function trigger(type, target, properties) {
    const event = Object.assign(new Event(type), properties);
    doc.dispatchEvent(Object.defineProperty(event, 'target', { value: target }));
    return event;
  }
  const win = { document: doc, localStorage };
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId: panel }) },
    openRightbar() { assert.fail('Tile wrote global openRightbar'); },
    closeRightbar() { assert.fail('Tile wrote global closeRightbar'); },
  };
  const compat = createTileHostCompat({ slots, layout, uiWorkspace: workspace, sessions }, win, 'tile');
  const dispose = compat.install();
  const unbind = lateRightbar ? undefined : compat.bindRightbar(sidebar);
  const unbridge = compat.bridge('tileLayout.session', component);
  const makeCard = (anchor, sessionId) => {
    const target = { closest: selector => selector === '[data-tile-session]' ? { dataset: { tileSession: anchor } } : null };
    const calls = [];
    const reference = { sessionId };
    const card = {
      anchor, sessionId, isVisible: () => true, liveReference: () => reference,
      openRightbar() { calls.push(['mount']); },
      navigate(...args) { calls.push(['navigate', ...args]); },
      openWorkspace(...args) { calls.push(['workspace', ...args]); },
    };
    const unregister = compat.registerCard(card);
    return { card, calls, target, unregister, reference };
  };
  const adopt = (id, layout = { expanded: true, mode: 'push' }) => {
    const calls = [];
    sidebar.adopted.set(id, {
      store: {
        getSnapshot: () => ({ bySession: { [id]: { layout } } }),
        subscribe: () => () => {},
        actions: {
          setExpanded: (...args) => calls.push(['expand', ...args]),
          setMode: (...args) => calls.push(['mode', ...args]),
          splitPane: (...args) => calls.push(['split', ...args]),
        },
      },
    });
    return calls;
  };
  return { compat, doc, win, slots, sidebar, workspace, makeCard, adopt, trigger,
    setTriggers: value => { triggers = value; }, setPanel: id => { panel = id; },
    dispose() { unbridge(); unbind?.(); dispose(); },
  };
}

test('the client defers and unloads the native tile view without a rightbar service', async t => {
  const preferenceReads = [];
  const preferences = new Map([[STORAGE_KEY, '["a","b","c"]']]);
  const storage = {
    getItem(key) { preferenceReads.push(key); return preferences.get(key) ?? null; },
    setItem(key, value) { preferences.set(key, value); },
  };
  const window = Object.assign(new EventTarget(), {
    document: new EventTarget(), localStorage: storage, sessionStorage: storage, matchMedia: () => ({ matches: false }),
  });
  let cursor = 0;
  const hooks = [];
  let panelEffect;
  let collectEffect = false;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Component: class {},
    memo: component => component,
    useMemo(make, deps) {
      const index = cursor++;
      const previous = hooks[index];
      if (!previous || deps.some((dep, position) => !Object.is(dep, previous.deps[position]))) {
        hooks[index] = { value: make(), deps };
      }
      return hooks[index].value;
    },
    useCallback(callback, deps) { return React.useMemo(() => callback, deps); },
    useRef(value) { return hooks[cursor++] ??= { current: value }; },
    useState(initial) {
      const index = cursor++;
      if (!hooks[index]) {
        const value = typeof initial === 'function' ? initial() : initial;
        hooks[index] = { value: value?.width === 0 ? { width: 1700, height: 800 } : value,
          set: next => { hooks[index].value = typeof next === 'function' ? next(hooks[index].value) : next; } };
      }
      return [hooks[index].value, hooks[index].set];
    },
    useEffect(effect) { if (collectEffect) panelEffect = effect; },
    useLayoutEffect() {},
    useSyncExternalStore: (_subscribe, read) => read(),
  };
  const [client, panelClient] = await Promise.all(['client.js', 'client.panel.js']
    .map(file => readFile(new URL('../' + file, import.meta.url), 'utf8')));
  const modules = [];
  const requestsForChunks = [];
  const vm = { window, clearTimeout };
  window.__ModuleLoader__ = { load: definition => modules.push(definition) };
  const require = name => name === 'react' ? React : {};
  require.async = async name => {
    requestsForChunks.push(name);
    runInNewContext(panelClient, vm);
    const chunk = modules.at(-1);
    assert.equal(chunk.id, modules[0].id);
    assert.equal(name, './' + chunk.chunk);
    return chunk.factory(require);
  };
  runInNewContext(client, vm);
  const plugin = modules[0].factory(require);
  for (const name of ['sidebarRight', 'inputTriggers', 'remote', 'remote.commands']) {
    assert.equal(plugin.inject.includes(name), false);
  }

  const disposers = [];
  t.after(() => { for (const dispose of disposers.reverse()) dispose(); });
  const entries = new Map([['conversation.header', { component() {} }]]);
  const requests = [];
  const ctx = {
    effect: run => disposers.push(run()),
    plugin(child) {
      const effects = [];
      const scope = Object.create(this);
      scope.effect = run => effects.push(run());
      child.apply(scope);
      return { async dispose() { for (const stop of effects.reverse()) stop(); } };
    },
    inject: (names, apply) => requests.push({ names: [...names], apply }),
    slots: {
      entriesOfSlot: name => entries.has(name) ? [entries.get(name)] : [],
      register(spec, component) {
        entries.set(spec.name, { ...spec, component });
        return () => entries.delete(spec.name);
      },
      inject(_name, register) {
        const result = register();
        if (typeof result === 'function') disposers.push(result);
        else disposers.push(...result);
      },
    },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    locale: { register: () => () => {}, bind: () => key => key },
    uiWorkspace: { openSession() {}, openWorkspace() {}, connectWorkspace() {} },
    get sidebarRight() { assert.fail('The root scope read the optional sidebarRight service'); },
    get inputTriggers() { assert.fail('The root scope read the optional inputTriggers service'); },
    get remote() { assert.fail('The root scope read the optional remote service'); },
  };
  plugin.apply(ctx);
  assert.deepEqual(requestsForChunks, []);
  assert.deepEqual(requests, []);
  assert.ok(preferenceReads.every(key => key === 'dsh-tile-layout:active-panel:v1'));
  assert.equal(window.__dshTileCompat__, undefined);
  assert.equal(entries.get('main').key, 'dsh-tile-layout');
  assert.ok(entries.has('sidebar.panellist'));
  const header = entries.get('conversation.session.header.utilities').component({
    sessionId: 'a', useSessions: select => select({ byId: {} }), t: key => key,
  });
  const getToggle = () => header.type(header.props).children[1].props;
  assert.equal(getToggle()['aria-pressed'], true);
  getToggle().onClick();
  assert.equal(getToggle()['aria-pressed'], false);
  getToggle().onClick();
  assert.equal(getToggle()['aria-pressed'], true);
  assert.deepEqual(requestsForChunks, []);
  assert.ok(!preferenceReads.includes('dsh-tile-layout:sizing:v1'));

  collectEffect = true;
  const pending = entries.get('main').component({ t: key => key });
  collectEffect = false;
  assert.equal(pending.children[0].children[0], 'panelLoading');
  const closeBeforeLoad = panelEffect();
  closeBeforeLoad();
  await new Promise(setImmediate);
  assert.equal(window.__dshTileCompat__, undefined);
  assert.equal(entries.has('tileLayout.panel'), false);

  const closePanel = panelEffect();
  await new Promise(setImmediate);
  assert.deepEqual(requestsForChunks, ['./client.panel.js', './client.panel.js']);
  assert.deepEqual(requests.map(({ names }) => names), [['sidebarRight'], ['inputTriggers'], ['remote', 'remote.commands']]);
  assert.equal(typeof requests[0].apply, 'function');
  hooks.length = 0;
  const calls = [];
  const view = entries.get('tileLayout.session').component({
    sessionId: 'session-a', rightbarMounted: true, presentation: {},
    useSession: select => select({ openState: 'open', blank: false }),
    useConversation: select => select({ activeTargets: new Set(['chat']) }),
    renderSlot: name => calls.push(name),
    renderFactorySlot: (name, props) => calls.push(name, props.variant),
  });
  assert.deepEqual(calls, ['conversation.header', 'conversation.content', 'main']);
  assert.equal(view.children[1], false);
  const state = window.__dshTileCompat__();
  assert.equal(state.layoutIsolation, false);
  assert.equal(state.rightbarRouting, false);
  assert.equal(state.inputTriggerWarmGate, false);
  assert.equal(state.commandsListCoalescer, false);
  assert.deepEqual(Object.keys(state.errors), ['inputTriggerWarmGate', 'commandsListCoalescer']);

  const workspaces = { archivedSessionIds: [], items: [], phase: 'ready' };
  const sessions = { ids: [], byId: {}, phase: 'ready' };
  const panelProps = {
    useWorkspaces: select => select(workspaces),
    useSessions: select => select(sessions),
    useSessionStatus: () => undefined,
    t: key => key, SessionProvider() {}, renderSlot() {},
  };
  function collect(node, type) {
    if (Array.isArray(node)) return node.flatMap(child => collect(child, type));
    if (!node || typeof node !== 'object') return [];
    return node.type?.name === type ? [node.props] : collect(node.children, type);
  }
  function renderPanel() {
    cursor = 0;
    return entries.get('tileLayout.panel').component(panelProps);
  }
  function sameProps(actual, expected) {
    assert.deepEqual(Object.keys(actual), Object.keys(expected));
    for (const key of Object.keys(expected)) assert.ok(Object.is(actual[key], expected[key]), `Changed prop: ${key}`);
  }
  const initialView = renderPanel();
  const initialCards = collect(initialView, 'TileCard');
  assert.equal(initialCards.length, 3);

  const splitter = collect(initialView, 'Splitter')[0];
  assert.ok(splitter);
  splitter.begin().update(70, false);
  const previewView = renderPanel();
  const previewCards = collect(previewView, 'TileCard');
  assert.notEqual(collect(previewView, 'Splitter')[0].value, splitter.value);
  previewCards.forEach((props, index) => sameProps(props, initialCards[index]));

  const [a, b, c] = previewCards;
  a.actions.startDrag('a', { dataTransfer: { setData() {} } });
  b.actions.dragOver('b', { preventDefault() {}, dataTransfer: {} });
  const [dragged, dropTarget, sibling] = collect(renderPanel(), 'TileCard');
  sameProps(dragged, { ...a, dragging: true });
  sameProps(dropTarget, { ...b, drop: true });
  sameProps(sibling, c);
  closePanel();
  assert.equal(entries.has('tileLayout.panel'), false);
  assert.equal(window.__dshTileCompat__, undefined);
});

test('a late rightbar service restores the store and routes tabs until its scope unloads', t => {
  const fixture = compatFixture({ lateRightbar: true });
  const { compat, sidebar, makeCard, adopt, slots } = fixture;
  t.after(fixture.dispose);
  const a = makeCard('a', 's1');
  const b = makeCard('b', 's2');
  const c = makeCard('c', 's3');
  const unwatch = compat.subscribeSlots(() => {
    if (compat.canRenderNativeRightbar) observeTileRightbar(compat, a.reference, a.card.openRightbar)();
  });
  t.after(unwatch);
  const persisted = adopt('s1');
  assert.equal(compat.canRenderNativeRightbar, false);
  assert.equal(compat.resolveRightbarStore(a.reference), undefined);
  const methods = ['openResource', 'openTab', 'openTabIn'];
  const originals = methods.map(method => sidebar[method]);
  const unbind = compat.bindRightbar(sidebar);
  assert.equal(compat.canRenderNativeRightbar, true);
  assert.deepEqual(a.calls, [['mount']]);
  const address = 'dsh-resource://file/session/s1/src/a';
  sidebar.openResource(address);
  sidebar.openTab('browser', { sessionId: 's1' });
  assert.deepEqual(persisted, [['expand', 's1', true], ['expand', 's1', true]]);
  slots.hostFace = () => ({
    scope: () => ({ bindingSource: ref => ({ getSnapshot: () => ({ key: ref.sessionId }) }) }),
    storeOf: (_entry, { key }) => {
      adopt(key, { expanded: false, tabs: {} });
      return compat.adoptedStore(key);
    },
  });
  const terminal = { params: { terminalId: 'pty' } };
  sidebar.openTabIn('s2', 'terminal', terminal);
  assert.deepEqual(b.calls, [['mount']]);
  const tabs = compat.adoptedStore('s2').getSnapshot().bySession.s2.layout.tabs;
  assert.equal(tabs['tab-pty'].contentId, 'content-pty');
  sidebar.openTab('files', { sessionId: 's3' });
  unbind();
  assert.equal(compat.canRenderNativeHeader, true);
  assert.equal(compat.canRenderNativeRightbar, false);
  assert.deepEqual(methods.map(method => sidebar[method]), originals);
  adopt('s3');
  const unbindAgain = compat.bindRightbar(sidebar);
  assert.equal(compat.flushRightbar(c.card), true);
  unbindAgain();
  assert.deepEqual(sidebar.calls, [
    ['resource', 's1', address], ['tab', 's1', 'browser', { sessionId: 's1' }],
    ['tab', 's2', 'terminal', terminal],
  ]);
});

test('authorizes only the registered plugin entry and restores it without changing declared-child enumeration', () => {
  const { slots, component, entry } = makeSlots();
  const original = Object.getOwnPropertyDescriptors(entry.children);
  const reports = [];
  const restore = bridgeTileSlots(slots, 'tileLayout.session', component, (...args) => reports.push(args));
  assert.deepEqual(entry.children['conversation.header'], { kind: 'single', scope: 'session-maybe' });
  assert.deepEqual(entry.children['rightbar.session'], { kind: 'single', scope: 'session' });
  assert.equal(slots.entriesOfSlot('tileLayout.session')[0].children['conversation.header'], undefined);
  assert.deepEqual(Object.keys(entry.children), ['tileLayout.pane']);
  assert.deepEqual(reports.map(item => item.slice(0, 2)), [['conversation.header', true], ['rightbar.session', true]]);
  restore();
  assert.deepEqual(Object.getOwnPropertyDescriptors(entry.children), original);
});

test('frozen or replaced authorization surfaces are safe', () => {
  for (const freeze of [fixture => Object.freeze(fixture.entry.children), fixture => Object.freeze(fixture.entry)]) {
    const fixture = makeSlots();
    freeze(fixture);
    const errors = [];
    const restore = bridgeTileSlots(fixture.slots, 'tileLayout.session', fixture.component, (_name, value, error) => {
      if (!value && error) errors.push(error);
    });
    assert.equal(errors.length, 2);
    assert.equal(fixture.entry.children['conversation.header'], undefined);
    restore();
  }
  const fixture = makeSlots();
  const restore = bridgeTileSlots(fixture.slots, 'tileLayout.session', fixture.component, () => {});
  const replacement = {};
  fixture.entry.children['rightbar.session'] = replacement;
  restore();
  assert.equal(fixture.entry.children['rightbar.session'], replacement);
});

test('a host seat that registers late gains authorization and can unload again', () => {
  const fixture = makeSlots();
  let headerReady = false;
  const listeners = new Map();
  const entries = fixture.slots.entriesOfSlot;
  fixture.slots.entriesOfSlot = key => key === 'conversation.header' && !headerReady ? [] : entries(key);
  fixture.slots.subscribe = (key, listener) => {
    listeners.set(key, listener);
    return () => listeners.delete(key);
  };
  const restore = bridgeTileSlots(fixture.slots, 'tileLayout.session', fixture.component, () => {});
  assert.equal(fixture.entry.children['conversation.header'], undefined);
  headerReady = true;
  listeners.get('conversation.header')();
  assert.equal(fixture.entry.children['conversation.header'].scope, 'session-maybe');
  headerReady = false;
  listeners.get('conversation.header')();
  assert.equal(fixture.entry.children['conversation.header'], undefined);
  restore();
  assert.equal(listeners.size, 0);
});

test('parses explicit session owners and subagent chat parent owners', () => {
  assert.equal(tileResourceSessionId('dsh-resource://file/session/%E4%BC%9A%E8%AF%9D//tmp/a'), '会话');
  assert.equal(tileResourceSessionId('dsh-resource://subagentchat/session/child?parent=root&mode=continuable'), 'root');
  assert.equal(tileResourceSessionId('browser', { params: { sessionId: 'b' } }), 'b');
  assert.equal(tileResourceSessionId('dsh-resource://file/session/%ZZ/a'), undefined);
});

test('explicit owner takes precedence, and requests flush once in arrival order after adoption', () => {
  const fixture = compatFixture();
  const a = fixture.makeCard('a', 's1');
  const b = fixture.makeCard('b', 's2');
  fixture.trigger('pointerdown', a.target);
  assert.equal(fixture.compat.flushRightbar(b.card), false);
  fixture.sidebar.openResource('dsh-resource://file/session/s2/src/a', { params: { line: 4 } });
  fixture.sidebar.openTab('browser', { sessionId: 's2' });
  assert.deepEqual(a.calls, []);
  assert.deepEqual(b.calls, [['mount'], ['mount']]);
  assert.deepEqual(fixture.sidebar.calls, []);
  const adoption = fixture.adopt('s2');
  assert.equal(fixture.compat.flushRightbar(b.card), true);
  assert.equal(fixture.compat.flushRightbar(b.card), true);
  assert.deepEqual(fixture.sidebar.calls, [
    ['resource', 's2', 'dsh-resource://file/session/s2/src/a', { params: { line: 4 } }],
    ['tab', 's2', 'browser', { sessionId: 's2' }],
  ]);
  assert.deepEqual(adoption[0], ['expand', 's2', true]);
  fixture.dispose();
});

test('a sleeping card waits for the next adopted store rather than using its old store', () => {
  const fixture = compatFixture();
  const { card } = fixture.makeCard('a', 's1');
  const liveReference = card.liveReference;
  card.liveReference = () => undefined;
  const old = fixture.adopt('s1');
  fixture.sidebar.openTab('files', { sessionId: 's1' });
  assert.deepEqual(old, []);
  assert.deepEqual(fixture.sidebar.calls, []);
  card.liveReference = liveReference;
  fixture.adopt('s1');
  assert.equal(fixture.compat.flushRightbar(card), true);
  assert.deepEqual(fixture.sidebar.calls, [['tab', 's1', 'files', { sessionId: 's1' }]]);
  fixture.dispose();
});

test('captures portal and context-menu owner without carrying the gesture into a later event', async () => {
  const fixture = compatFixture();
  const a = fixture.makeCard('a', 's1');
  fixture.adopt('s1');
  const trigger = { ...a.target, getAttribute: key => key === 'aria-controls' ? 'menu-a' : null };
  fixture.setTriggers([trigger]);
  fixture.trigger('click', { id: 'menu-a', closest: () => null });
  fixture.sidebar.openTab('files');
  fixture.trigger('contextmenu', a.target);
  await Promise.resolve();
  fixture.trigger('click', { closest: selector => selector === '[data-context-menu]' ? {} : null });
  fixture.workspace.openSession('child');
  await new Promise(resolve => setTimeout(resolve, 0));
  fixture.sidebar.openTab('terminal');
  fixture.trigger('click', { closest: () => null });
  fixture.workspace.openSession('other');
  assert.deepEqual(a.calls, [['mount'], ['navigate', 'child']]);
  assert.deepEqual(fixture.sidebar.calls, [['tab', 's1', 'files'], ['globalTab', 'terminal']]);
  assert.deepEqual(fixture.workspace.calls, [['globalSession', 'other']]);
  fixture.dispose();
});

test('card-local navigation preserves addresses and explicit main-view bypass', () => {
  const fixture = compatFixture();
  const a = fixture.makeCard('a', 's1');
  const address = { parentSessionId: 's1', childSessionId: 'child', mode: 'continuable' };
  fixture.compat.captureCard('a', { type: 'keydown' });
  fixture.workspace.openSession(address);
  const beforeOpen = () => {};
  fixture.workspace.openWorkspace('project', beforeOpen, { agentPreset: 'preset' });
  fixture.compat.runWithMainNavigationBypass(() => fixture.workspace.openSession(address));
  fixture.setPanel(null);
  fixture.workspace.openSession('main');
  assert.deepEqual(a.calls, [
    ['navigate', address], ['workspace', 'project', beforeOpen, { agentPreset: 'preset' }],
  ]);
  assert.deepEqual(fixture.workspace.calls, [['globalSession', address], ['globalSession', 'main']]);
  fixture.dispose();
});

test('rightbar callbacks update only the card and retain scoped controls', () => {
  const fixture = compatFixture();
  const a = fixture.makeCard('a', 's1');
  const operations = fixture.adopt('s1');
  const presentation = [];
  const owner = fixture.compat.rightbarOwner(a.card, update => presentation.push(update));
  owner.syncPresentation({ shown: true, track: true, fullscreen: false });
  owner.measureRoom(pane => pane === 'allowed');
  owner.splitPane('blocked');
  owner.splitPane('allowed');
  owner.toggleFullscreen();
  owner.reportAutoFullscreen(true);
  owner.toggleFullscreen();
  owner.openTab('guide');
  // DSH 0.4 passes (sessionId, presentation) and derives autoFullscreen from shown && fullscreen && !track.
  owner.syncPresentation('other', { shown: true, track: false, fullscreen: true });
  owner.syncPresentation('s1', { shown: true, track: false, fullscreen: true });
  owner.toggleFullscreen();
  assert.deepEqual(presentation, [
    { shown: true, track: true, fullscreen: false },
    { shown: true, track: false, fullscreen: true },
  ]);
  assert.deepEqual(operations, [['split', 's1', 'allowed'], ['mode', 's1', 'fullscreen'],
    ['expand', 's1', false], ['mode', 's1', 'push'],
    ['expand', 's1', false], ['mode', 's1', 'push']]);
  assert.deepEqual(fixture.sidebar.calls, [['tab', 's1', 'guide', undefined]]);
  fixture.dispose();
});

test('an agent terminal with an adopted store is opened synchronously and unloaded cards drop queued calls', () => {
  const fixture = compatFixture();
  const a = fixture.makeCard('a', 's1');
  const b = fixture.makeCard('b', 's2');
  fixture.adopt('s1');
  fixture.sidebar.openTabIn('s1', 'terminal', { params: { terminalId: 'pty' } });
  fixture.sidebar.openTab('files', { sessionId: 's2' });
  b.unregister();
  fixture.adopt('s2');
  assert.equal(fixture.compat.flushRightbar(b.card), false);
  assert.deepEqual(a.calls, [['mount']]);
  assert.deepEqual(fixture.sidebar.calls, [['tab', 's1', 'terminal', { params: { terminalId: 'pty' } }]]);
  fixture.dispose();
});

test('the first agent terminal is committed in time for the opener to bind it', () => {
  const fixture = compatFixture();
  const { card, calls, reference } = fixture.makeCard('a', 's1');
  const entry = fixture.slots.entriesOfSlot('rightbar.session')[0];
  const binding = { key: 's1', ctx: {} };
  let storeResolutions = 0;
  fixture.slots.hostFace = () => ({
    scope: scope => {
      assert.equal(scope, 'session');
      return { bindingSource(ref) {
        assert.equal(ref, reference);
        return { getSnapshot: () => binding };
      } };
    },
    storeOf(actualEntry, actualBinding) {
      assert.equal(actualEntry, entry);
      assert.equal(actualBinding, binding);
      storeResolutions++;
      fixture.adopt('s1', { expanded: false, tabs: {} });
      return fixture.sidebar.adopted.get('s1').store;
    },
  });
  const sidebar = fixture.sidebar;
  const tabsIn = id => Object.values(sidebar.adopted.get(id)?.store.getSnapshot().bySession[id].layout.tabs ?? {});
  const bindings = new Map();
  for (const terminalId of ['pty-a', 'pty-b']) {
    const before = new Set(tabsIn('s1').map(tab => tab.id));
    sidebar.openTabIn('s1', 'terminal', { params: { terminalId } });
    const opened = tabsIn('s1').find(tab => tab.kind === 'terminal' && !before.has(tab.id));
    assert.ok(opened, 'the host must see the tab immediately after openTabIn');
    bindings.set(opened.contentId, terminalId);
  }
  assert.deepEqual([...bindings], [['content-pty-a', 'pty-a'], ['content-pty-b', 'pty-b']]);
  assert.equal(storeResolutions, 1);
  assert.deepEqual(calls, [['mount'], ['mount']]);
  assert.equal(fixture.compat.flushRightbar(card), true);
  assert.equal(tabsIn('s1').length, 2);
  assert.equal(sidebar.calls.length, 2);
  fixture.dispose();
});

test('terminal calls without a live reference do not queue unbound tabs', () => {
  const fixture = compatFixture();
  const { card, calls } = fixture.makeCard('a', 's1');
  const liveReference = card.liveReference;
  card.liveReference = () => undefined;
  fixture.sidebar.openTabIn('s1', 'terminal', { params: { terminalId: 'pty' } });
  assert.deepEqual(calls, []);
  card.liveReference = liveReference;
  const actions = fixture.adopt('s1', { expanded: false, tabs: {} });
  assert.equal(fixture.compat.flushRightbar(card), true);
  assert.deepEqual(actions, []);
  assert.equal(fixture.sidebar.calls.length, 1);
  assert.deepEqual(fixture.sidebar.adopted.get('s1').store.getSnapshot().bySession.s1.layout.tabs, {});
  fixture.dispose();
});

test('unload restores descriptors and diagnostics only while still owned', () => {
  const fixture = compatFixture();
  const describe = fixture.win.__dshTileCompat__;
  const snapshot = describe();
  for (const key of ['slotHeaderBridge', 'slotRightbarBridge', 'layoutIsolation', 'rightbarRouting', 'navigationRouting']) {
    assert.equal(snapshot[key], true);
  }
  assert.throws(() => { snapshot.layoutIsolation = false; }, TypeError);
  const replacement = () => {};
  fixture.sidebar.openTab = replacement;
  fixture.dispose();
  assert.equal(fixture.sidebar.openTab, replacement);
  assert.equal(Object.hasOwn(fixture.sidebar, 'openResource'), false);
  assert.equal(Object.hasOwn(fixture.workspace, 'openSession'), false);
  assert.equal(Object.hasOwn(fixture.win, '__dshTileCompat__'), false);
  assert.equal(describe().layoutIsolation, false);
});

function guardedTileService(target) {
  return new Proxy(target, {
    get(service, key) {
      const value = Reflect.get(service, key, service);
      if (typeof value !== 'function') return value;
      return (...args) => {
        const result = Reflect.apply(value, service, args);
        return result instanceof Promise ? result.then(value => value) : result;
      };
    },
  });
}

function warmFixture() {
  const retention = new Map();
  const drafts = new Map();
  const calls = [];
  const controllers = new Map();
  class InputTriggers {
    live = { sources: [], controllers: { get values() { return controllers.values(); } } };
    registerSource(source) {
      this.live.sources.push(source);
      for (const [binding] of controllers) source.warm(binding);
      return () => { this.live.sources.splice(this.live.sources.indexOf(source), 1); };
    }
    sessionOf(binding) {
      const current = controllers.get(binding);
      if (current) return current;
      const controller = {
        deps: binding,
        toggleSource(name) { calls.push(['menu', binding.sessionId, name]); },
        adjudicate() { calls.push(['adjudicate', binding.sessionId]); },
        resolveClaim() { calls.push(['claim', binding.sessionId]); },
        track(draft) { calls.push(['track', binding.sessionId, draft]); },
        dispose: () => controllers.delete(binding),
      };
      for (const source of this.live.sources) source.warm(binding);
      controllers.set(binding, controller);
      return controller;
    }
  }
  const native = new InputTriggers();
  function source(name) {
    return { name, trigger: '/', warm(binding) {
      assert.equal(this.name, name);
      calls.push([name, binding.sessionId]);
    } };
  }
  function cell(id) {
    if (!retention.has(id)) retention.set(id, { listeners: new Set(), snapshot: { referenceCount: 0, retainedBy: {} } });
    return retention.get(id);
  }
  const sessions = {
    retainInfo(id) {
      const { listeners } = cell(id);
      return { getSnapshot: () => cell(id).snapshot, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
    },
  };
  const fixture = compatFixture({ sessions, localStorage: { getItem: key => drafts.get(key) } });
  function setOwners(id, retainedBy) {
    const entry = cell(id);
    entry.snapshot = { retainedBy, referenceCount: Object.values(retainedBy).reduce((total, count) => total + count, 0) };
    for (const fn of entry.listeners) fn();
  }
  function card(id, retainedBy = { tileLayout: 1 }, anchor = id) {
    setOwners(id, retainedBy);
    return fixture.makeCard(anchor, id);
  }
  function open(sessionId) { return native.sessionOf({ sessionId }); }
  const controllerOf = id => [...controllers.values()].find(controller => controller.deps.sessionId === id);
  function saveDraft(id, draft) { drafts.set(`dsh.conversation.${id}`, JSON.stringify({ draft })); }
  const commands = source('commands');
  const original = commands.warm;
  native.registerSource(commands);
  const off = fixture.compat.bindInputTriggers(guardedTileService(native));
  return { ...fixture, native, calls, commands, original, off, source, card, open, controllerOf, saveDraft, setOwners };
}

test('cold card focus keeps warms deferred until a pointer, navigation, or editing gesture', t => {
  const f = warmFixture();
  t.after(f.dispose);
  f.native.registerSource(f.source('skills'));
  const cards = ['one', 'two', 'three', 'four'].map(id => f.card(id));
  for (const { card, target } of cards) {
    f.open(card.sessionId);
    const nativeEvent = f.trigger('focusin', target);
    f.compat.captureCard(card.anchor, { type: 'focus', nativeEvent });
  }
  const counters = () => f.win.__dshTileCompat__().counters;
  assert.equal(counters().deferredWarms, 8);
  assert.equal(counters().flushedWarms, 0);
  assert.deepEqual(f.calls, []);

  f.trigger('pointerdown', cards[0].target);
  f.trigger('focusin', cards[0].target);
  assert.deepEqual(f.calls, [['commands', 'one'], ['skills', 'one']]);

  f.trigger('keydown', f.doc, { key: 'Tab' });
  f.trigger('focusin', cards[1].target);
  f.trigger('focusin', cards[2].target);
  assert.deepEqual(f.calls.slice(2), [['commands', 'two'], ['skills', 'two']]);
  assert.equal(counters().flushedWarms, 4);

  f.trigger('keydown', cards[2].target, { key: 'a' });
  assert.deepEqual(f.calls.slice(4), [['commands', 'three'], ['skills', 'three']]);
  f.trigger('input', cards[3].target);
  assert.deepEqual(f.calls.slice(6), [['commands', 'four'], ['skills', 'four']]);
  assert.equal(counters().flushedWarms, 8);
});

test('navigation focus must follow a recent key and can reach a card through a React portal', async t => {
  const f = warmFixture();
  t.after(f.dispose);
  const { card, target } = f.card('one');
  f.open(card.sessionId);

  f.trigger('keydown', f.doc, { key: 'a' });
  f.trigger('focusin', target);
  f.trigger('keydown', f.doc, { key: 'Tab' });
  f.trigger('focusin', f.doc);
  f.trigger('focusin', target);
  f.trigger('keydown', f.doc, { key: 'Tab' });
  await new Promise(resolve => setTimeout(resolve, 0));
  f.trigger('focusin', target);
  assert.deepEqual(f.calls, []);

  f.trigger('keydown', f.doc, { key: 'ArrowDown' });
  const nativeEvent = f.trigger('focusin', f.doc);
  f.compat.captureCard(card.anchor, { type: 'focus', nativeEvent });
  assert.deepEqual(f.calls, [['commands', 'one']]);
});

test('mouse, touch, click, and editor input events each flush their card immediately', t => {
  const f = warmFixture();
  t.after(f.dispose);
  for (const type of ['mousedown', 'touchstart', 'click', 'beforeinput', 'compositionstart', 'paste']) {
    const { target } = f.card(type);
    f.open(type);
    const start = f.calls.length;
    f.trigger(type, target);
    assert.deepEqual(f.calls.slice(start), [['commands', type]]);
  }
});

test('prewarm defers existing and late sources until click or direct menu/submit intent', () => {
  const f = warmFixture();
  const first = f.card('first');
  const menu = f.card('menu');
  const submit = f.card('submit');
  const claim = f.card('claim');
  for (const id of ['first', 'menu', 'submit', 'claim']) f.open(id);
  const skills = f.source('skills');
  const originalSkill = skills.warm;
  const unregister = f.native.registerSource(skills);
  assert.deepEqual(f.calls, []);
  assert.equal(f.win.__dshTileCompat__().inputTriggerWarmGate, true);
  assert.equal(f.win.__dshTileCompat__().counters.deferredWarms, 8);

  f.compat.captureCard(first.card.anchor, { type: 'click' });
  f.controllerOf(menu.card.sessionId).toggleSource('command');
  const input = { submit() { assert.equal(this, input); f.calls.push(['submit', 'submit']); } };
  const releasePrimary = f.compat.bindCardSubmit(submit.card, input);
  const second = f.card('submit', { tileLayout: 2 }, 'second');
  const releaseSecondary = f.compat.bindCardSubmit(second.card, input);
  releasePrimary();
  input.submit();
  f.controllerOf(claim.card.sessionId).adjudicate();
  assert.deepEqual(f.calls, [
    ['commands', 'first'], ['skills', 'first'],
    ['commands', 'menu'], ['skills', 'menu'], ['menu', 'menu', 'command'],
    ['commands', 'submit'], ['skills', 'submit'], ['submit', 'submit'],
    ['commands', 'claim'], ['skills', 'claim'], ['adjudicate', 'claim'],
  ]);
  releaseSecondary();
  const files = f.source('files');
  const removeFiles = f.native.registerSource(files);
  assert.deepEqual(f.calls.slice(-4), [['files', 'first'], ['files', 'menu'], ['files', 'submit'], ['files', 'claim']]);
  assert.equal(f.win.__dshTileCompat__().counters.flushedWarms, 8);
  removeFiles();
  unregister();
  assert.equal(skills.warm, originalSkill);
  f.off();
  assert.equal(f.commands.warm, f.original);
  assert.equal(Object.hasOwn(f.native, 'registerSource'), false);
  f.dispose();
});

test('prewarm honors saved drafts, flushes when a draft or main owner appears, and isolates detached cards', () => {
  const f = warmFixture();
  f.card('saved');
  f.saveDraft('saved', { text: '   /goal', references: [] });
  f.card('chip');
  f.saveDraft('chip', { text: '', command: { token: '/goal ' }, references: [] });
  f.card('main', { tileLayout: 1, mainView: 1 });
  f.card('other-owner', { tileLayout: 1, sidebar: 1 });
  for (const id of ['saved', 'chip', 'main', 'other-owner', 'non-tile']) f.open(id);
  f.setPanel(null);
  f.card('inactive-tile');
  f.open('inactive-tile');
  assert.deepEqual(f.calls, ['saved', 'chip', 'main', 'other-owner', 'non-tile', 'inactive-tile'].map(id => ['commands', id]));

  f.setPanel('tile');
  f.card('draft');
  const controller = f.open('draft');
  controller.track('  $anything');
  assert.deepEqual(f.calls.slice(-2), [['commands', 'draft'], ['track', 'draft', '  $anything']]);

  const unbound = f.card('unbound', { tileLayout: 1 }, 'rebind');
  f.open('unbound');
  unbound.unregister();
  const rebound = f.card('rebound', { tileLayout: 1 }, 'rebind');
  f.open('rebound');
  f.trigger('pointerdown', rebound.target);
  assert.deepEqual(f.calls.at(-1), ['commands', 'rebound']);
  assert.ok(f.calls.every(([, id]) => id !== 'unbound'));

  f.card('became-main');
  f.open('became-main');
  f.setOwners('became-main', { tileLayout: 1, mainView: 1 });
  assert.deepEqual(f.calls.at(-1), ['commands', 'became-main']);

  const released = f.card('released');
  f.open('released');
  f.setOwners('released', {});
  f.trigger('click', released.target);
  assert.ok(f.calls.every(([, id]) => id !== 'released'));
  const replacedWarm = () => {};
  f.commands.warm = replacedWarm;
  f.off();
  assert.equal(f.commands.warm, replacedWarm);
  assert.equal(Object.hasOwn(f.native, 'sessionOf'), false);
  f.dispose();
});

function commandListFixture({ configurable = true } = {}) {
  const calls = [];
  const namespace = {};
  const nativeReceiver = { ctx: 'native' };
  const pluginReceiver = { ctx: 'plugin' };
  const scopedReceiver = { ctx: 'scoped' };
  const descriptor = {
    configurable, enumerable: true,
    get() {
      const caller = this.ctx;
      return (...args) => new Promise((resolve, reject) => { calls.push({ caller, args, resolve, reject }); });
    },
  };
  Object.defineProperty(namespace, 'list', descriptor);
  const traced = receiver => new Proxy(namespace, { get: (target, key) => Reflect.get(target, key, receiver) });
  return { namespace, descriptor: Object.getOwnPropertyDescriptor(namespace, 'list'), calls,
    native: traced(nativeReceiver), scoped: traced(scopedReceiver),
    guarded: guardedTileService(traced(pluginReceiver)) };
}

test('Gateway getter preserves its caller and batches same-session refreshes without reusing the in-flight value', async () => {
  const f = commandListFixture();
  const scheduled = new Map();
  const counters = { coalescedCommandsListCalls: 0, trailingCommandsListRefreshes: 0 };
  let timer = 0;
  const gate = installTileCommandsList(f.guarded, counters, {
    schedule: (run, delay) => { assert.equal(delay, 60); scheduled.set(++timer, run); return timer; },
    cancel: id => scheduled.delete(id),
    isScoped: receiver => receiver.ctx === 'scoped',
  });
  const first = f.native.list('one');
  const second = f.guarded.list('one');
  const third = f.native.list('one');
  const other = f.native.list('two');
  const scoped = f.scoped.list();
  assert.deepEqual(f.calls.map(({ caller, args }) => [caller, args]), [
    ['native', ['one']], ['native', ['two']], ['scoped', []],
  ]);
  f.calls[0].resolve({ ok: true, value: 'old' });
  f.calls[1].resolve({ ok: true, value: 'other' });
  f.calls[2].resolve({ ok: true, value: 'scoped' });
  assert.equal((await first).value, 'old');
  assert.equal((await other).value, 'other');
  assert.equal((await scoped).value, 'scoped');
  assert.equal(scheduled.size, 1);

  const fourth = f.native.list('one');
  assert.deepEqual(counters, { coalescedCommandsListCalls: 2, trailingCommandsListRefreshes: 0 });
  scheduled.get(1)();
  scheduled.delete(1);
  assert.deepEqual([f.calls[3].caller, f.calls[3].args], ['plugin', ['one']]);
  const fifth = f.native.list('one');
  f.calls[3].resolve({ ok: true, value: 'fresh' });
  assert.deepEqual((await Promise.all([second, third, fourth])).map(value => value.value), ['fresh', 'fresh', 'fresh']);
  assert.equal(scheduled.size, 1);
  scheduled.get(2)();
  scheduled.delete(2);
  f.calls[4].resolve({ ok: true, value: 'newer' });
  assert.equal((await fifth).value, 'newer');
  assert.equal(counters.trailingCommandsListRefreshes, 2);
  gate.dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptor(f.namespace, 'list'), f.descriptor);
});

test('command list failures, reconnect and unload settle every waiter and discard superseded work', async () => {
  const f = commandListFixture();
  const counters = { coalescedCommandsListCalls: 0, trailingCommandsListRefreshes: 0 };
  const gate = installTileCommandsList(f.guarded, counters);
  const rejected = [f.native.list('one'), f.native.list('one')].map(call => assert.rejects(call, /request failed/));
  f.calls[0].reject(new Error('request failed'));
  await Promise.all(rejected);
  const refused = f.native.list('one');
  const cancelled = assert.rejects(f.native.list('one'), { code: 'gateway/cancelled', message: 'cancelled' });
  const failure = { ok: false, error: { code: 'gateway/cancelled', message: 'cancelled' } };
  f.calls[1].resolve(failure);
  assert.deepEqual(await refused, failure);
  await cancelled;

  const old = [f.native.list('one'), f.native.list('one')].map(call => assert.rejects(call, /connection reset/));
  gate.reset(new Error('connection reset'));
  await Promise.all(old);
  const fresh = f.native.list('one');
  f.calls[2].resolve({ ok: true, value: 'stale generation' });
  f.calls[3].resolve({ ok: true, value: 'new generation' });
  assert.equal((await fresh).value, 'new generation');

  const beforeUnload = f.native.list('one');
  const queued = assert.rejects(f.native.list('one'), /disposed/);
  f.calls[4].resolve({ ok: true });
  await beforeUnload;
  const replacement = () => () => [];
  Object.defineProperty(f.namespace, 'list', { get: replacement });
  gate.dispose();
  await queued;
  assert.equal(Object.getOwnPropertyDescriptor(f.namespace, 'list').get, replacement);
  assert.equal(f.calls.length, 5);
});

test('the command coalescer degrades visibly if read-only and resets through the optional scope event', async () => {
  const fixture = compatFixture({ sessions: {} });
  const readOnly = commandListFixture({ configurable: false });
  fixture.compat.bindCommands({ remote: { commands: readOnly.namespace }, on: assert.fail })();
  let state = fixture.win.__dshTileCompat__();
  assert.equal(state.commandsListCoalescer, false);
  assert.match(state.errors.commandsListCoalescer, /configurable Gateway getter/);
  assert.deepEqual(Object.getOwnPropertyDescriptor(readOnly.namespace, 'list'), readOnly.descriptor);

  const f = commandListFixture();
  let reset;
  let unsubscribed = false;
  const off = fixture.compat.bindCommands({
    remote: { commands: f.guarded },
    on(event, callback, options) {
      assert.deepEqual([event, options.prepend], ['connection/reset', true]);
      reset = callback;
      return () => { unsubscribed = true; };
    },
  });
  state = fixture.win.__dshTileCompat__();
  assert.equal(state.commandsListCoalescer, true);
  assert.equal(state.errors.commandsListCoalescer, undefined);
  const pending = assert.rejects(f.native.list('one'), /connection reset/);
  reset();
  await pending;
  off();
  assert.equal(unsubscribed, true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(f.namespace, 'list'), f.descriptor);
  fixture.dispose();
});
