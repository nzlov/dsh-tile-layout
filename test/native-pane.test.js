import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  connectTileWorkspace, createNativeTileComponents, createTileActivationQueue, createTileObserverPool, createTilePresence,
  observeTileRightbar, retainTileSession, syncElementInert, tileCardInert, tileConversationPhase, tileMustStayMounted,
  watchTileRootBinding, TILE_IDLE_DELAY_MS, TILE_PRELOAD_MARGIN,
} from '../src/native-pane.js';
import { createSessionBindingStore, tileSessionId } from '../src/state.js';

function inertNode() {
  const attributes = new Map();
  return {
    inert: false,
    hasAttribute: name => attributes.has(name),
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: name => attributes.delete(name),
  };
}

test('DOM inert synchronization sets and clears both the property and attribute', () => {
  const node = inertNode();
  syncElementInert(node, true);
  assert.equal(node.inert, true);
  assert.equal(node.hasAttribute('inert'), true);
  syncElementInert(node, false);
  assert.equal(node.inert, false);
  assert.equal(node.hasAttribute('inert'), false);
});

test('main native conversation matches the host phase and hero variants', () => {
  const content = { activeTargets: new Set() };
  const blank = { blank: true, openState: 'loading' };
  assert.deepEqual(tileConversationPhase(undefined), { phase: 'hero', hero: true });
  assert.deepEqual(tileConversationPhase('s', blank, content), { phase: 'settling', hero: false });
  assert.deepEqual(tileConversationPhase('s', blank, content, true), { phase: 'hero', hero: true });
  assert.deepEqual(tileConversationPhase('s', { ...blank, openState: 'error' }, content, true), { phase: 'hero', hero: true });
  assert.deepEqual(tileConversationPhase('s', { ...blank, openState: 'open' }, content), { phase: 'hero', hero: true });
  for (const session of [{ ...blank, promptAttempted: true }, { ...blank, running: true }, { ...blank, blank: false }]) {
    assert.deepEqual(tileConversationPhase('s', session, content, true), { phase: 'active', hero: false });
  }
  assert.deepEqual(tileConversationPhase('s', blank, { activeTargets: new Set(['chat']) }), { phase: 'active', hero: false });
});

test('a scoped pane dispatches main content, native header and rightbar only when enabled and requested', () => {
  const calls = [];
  let header = true;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Component: class {},
    memo: component => component,
    useCallback: callback => callback,
    useLayoutEffect: () => {},
    useSyncExternalStore: (subscribe, read) => read(),
  };
  const Button = () => {};
  const compat = {
    subscribeSlots() {},
    getSlotFlags: () => ({ canRenderNativeHeader: header, canRenderNativeRightbar: true }),
  };
  const { ScopedPane } = createNativeTileComponents(React, {}, compat, {}, { Button, statusLabels: { idle: 'statusIdle' } });
  const openWorkspace = () => {};
  const props = {
    card: { sessionId: 'session-a', openWorkspace }, sessionId: 'session-a', summaryBlank: false, title: 'A', status: 'idle', t: key => key,
    useSession: select => select({ blank: false, openState: 'open' }),
    useConversation: select => select({ activeTargets: new Set() }),
    renderSlot: (...args) => { calls.push(args); },
    renderFactorySlot: (...args) => { calls.push(args); },
    presentation: { shown: false, fullscreen: false, track: false },
  };
  let view = ScopedPane(props);
  assert.deepEqual(calls, [
    ['conversation.header', {}], ['conversation.content', { variant: 'main', phase: 'active', hero: false, onWorkspaceSelected: openWorkspace }],
  ]);
  assert.equal(view.children[1], undefined);
  header = false;
  calls.length = 0;
  view = ScopedPane({ ...props, rightbarMounted: true });
  assert.deepEqual(calls, [['conversation.content', { variant: 'main', phase: 'active', hero: false, onWorkspaceSelected: openWorkspace }]]);
  assert.equal(view.children[0].children[0].children[0].children[2].type, Button);
  assert.equal(view.children[1].props.card, props.card);

  const chat = inertNode();
  for (const [shown, fullscreen] of [[true, false], [true, true], [false, false]]) {
    view = ScopedPane({ ...props, rightbarMounted: true, presentation: { shown, fullscreen, track: shown && !fullscreen } });
    view.children[0].props.ref(chat);
    assert.equal(chat.inert, fullscreen);
    assert.equal(chat.hasAttribute('inert'), fullscreen);
    assert.equal(view.children[1].props.inert, undefined);
    assert.equal(view.children[1].props.ref, undefined);
  }
});

test('the shared store restores an expanded rightbar and keeps collapsed sessions lazy', () => {
  let expanded = true;
  const listeners = new Set();
  const store = {
    getSnapshot: () => ({ bySession: { session: { layout: { expanded } } } }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const reference = { sessionId: 'session' };
  const compat = {
    resolveRightbarStore(ref) { assert.equal(ref, reference); return store; },
    subscribeRightbarSlot() {},
  };
  const mounts = [];
  const bind = () => observeTileRightbar(compat, reference, () => mounts.push(reference.sessionId));
  const setExpanded = value => { expanded = value; for (const listener of listeners) listener(); };
  bind()();
  assert.deepEqual(mounts, ['session']);
  assert.equal(listeners.size, 0);

  setExpanded(false);
  const unbind = bind();
  assert.deepEqual(mounts, ['session']);
  setExpanded(true);
  setExpanded(true);
  assert.deepEqual(mounts, ['session', 'session']);
  unbind();
  setExpanded(false);
  setExpanded(true);
  assert.deepEqual(mounts, ['session', 'session']);
});

test('an external root rebind invalidates a pending workspace connection before draft handoff', async () => {
  let saved = null;
  const storage = { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
  const events = new EventTarget();
  const bindings = createSessionBindingStore(() => storage, events);
  const anchor = 'original';
  const readRoot = () => tileSessionId(bindings.getSnapshot().targets, anchor);
  const request = { current: 0 };
  const unsubscribe = watchTileRootBinding(bindings, readRoot, request);
  let finish;
  const ctx = { uiWorkspace: { connectWorkspace: () => new Promise(resolve => { finish = resolve; }) } };
  const compat = { hasOtherCardSession: assert.fail };
  const params = { anchor, root: readRoot(), request, workspaceId: 'work' };
  const open = connectTileWorkspace(ctx, compat, bindings, params, assert.fail);
  bindings.bind('unrelated', 'other');
  assert.equal(request.current, 1);
  saved = JSON.stringify({ [anchor]: 'newer' });
  events.dispatchEvent(Object.assign(new Event('storage'), { key: null, storageArea: storage }));
  assert.equal(request.current, 2);
  finish('stale');
  await open;
  assert.equal(readRoot(), 'newer');

  const committed = [];
  const latest = connectTileWorkspace(ctx, { hasOtherCardSession: () => false }, bindings,
    { ...params, root: readRoot() }, id => committed.push(id));
  finish('latest');
  await latest;
  assert.deepEqual(committed, ['latest']);
  unsubscribe();
  bindings.dispose();
});

test('a root round trip invalidates a request waiting for a replacement session', async () => {
  let saved = null;
  const storage = { getItem: () => saved, setItem: (_key, value) => { saved = value; } };
  const bindings = createSessionBindingStore(() => storage, new EventTarget());
  const anchor = 'original';
  const readRoot = () => tileSessionId(bindings.getSnapshot().targets, anchor);
  const request = { current: 0 };
  const unsubscribe = watchTileRootBinding(bindings, readRoot, request);
  let finish;
  const ctx = {
    uiWorkspace: { connectWorkspace: async () => 'occupied' },
    sessions: { create: () => new Promise(resolve => { finish = resolve; }) },
  };
  const open = connectTileWorkspace(ctx, { hasOtherCardSession: () => true }, bindings,
    { anchor, root: readRoot(), request, workspaceId: 'work' }, assert.fail);
  await Promise.resolve();
  bindings.bind(anchor, 'newer');
  bindings.bind(anchor, 'original');
  finish('stale');
  await open;
  assert.equal(request.current, 3);
  unsubscribe();
  bindings.dispose();
});

test('workspace completion sees a newer stored root before the storage event arrives', async () => {
  let saved = null;
  const bindings = createSessionBindingStore(() => ({ getItem: () => saved }), new EventTarget());
  let finish;
  const ctx = { uiWorkspace: { connectWorkspace: () => new Promise(resolve => { finish = resolve; }) } };
  const request = { current: 0 };
  const open = connectTileWorkspace(ctx, { hasOtherCardSession: assert.fail }, bindings,
    { anchor: 'original', root: 'original', request, workspaceId: 'work' }, assert.fail);
  saved = JSON.stringify({ original: 'newer' });
  finish('stale');
  await open;
  assert.equal(request.current, 1);
  assert.equal(tileSessionId(bindings.getSnapshot().targets, 'original'), 'newer');
  bindings.dispose();
});

function presenceFixture(onChange) {
  let next = 0;
  const timers = new Map();
  const calls = [];
  const presence = createTilePresence(value => { calls.push(value); onChange?.(value); }, {
    schedule: (run, delay) => {
      assert.equal(delay, 12_000);
      assert.equal(delay, TILE_IDLE_DELAY_MS);
      timers.set(++next, run);
      return next;
    },
    cancel: id => timers.delete(id),
  });
  const tick = () => {
    const ready = [...timers.values()];
    timers.clear();
    for (const run of ready) run();
  };
  return { presence, calls, timers, tick };
}

test('view proximity lazily retains, and an idle offscreen view releases after grace without a wake loop', () => {
  const calls = [];
  const reference = { ready: Promise.resolve(), release: () => calls.push('release') };
  const address = { childSessionId: 'child', parentSessionId: 'root', mode: 'continuable' };
  const sessions = {
    retain(target, options) {
      assert.equal(target, address);
      assert.deepEqual(options, { source: 'tileLayout' });
      calls.push('retain');
      return reference;
    },
  };
  let release;
  const { presence, tick } = presenceFixture(awake => {
    if (awake) release = retainTileSession(sessions, address, actual => assert.equal(actual, reference), assert.fail);
    else release();
  });
  presence.update({ visible: false, near: false });
  assert.deepEqual(calls, []);
  presence.update({ visible: false, near: true });
  assert.deepEqual(calls, ['retain']);
  presence.update({ visible: true, near: true });
  tick();
  assert.deepEqual(calls, ['retain']);
  presence.update({ visible: false, near: true });
  tick();
  presence.update({ visible: false, near: true });
  assert.deepEqual(calls, ['retain', 'release']);
  presence.update({ visible: true, near: true });
  assert.deepEqual(calls, ['retain', 'release', 'retain']);
  presence.dispose();
  release();
});

test('running, pending interaction, rightbar, terminal and editing each cancel offscreen sleep', () => {
  for (const reason of ['running', 'pendingInteraction', 'submitting', 'rightbarOpen', 'terminalActive', 'editing', 'focused']) {
    const { presence, calls, tick, timers } = presenceFixture();
    presence.update({ visible: true, near: true });
    presence.update({});
    assert.equal(timers.size, 1);
    presence.update({ held: tileMustStayMounted({ [reason]: true }) });
    tick();
    assert.deepEqual(calls, [true], reason);
    presence.update({ held: tileMustStayMounted({}) });
    tick();
    assert.deepEqual(calls, [true, false], reason);
    presence.dispose();
  }
});

test('opening a lazy rightbar wakes an offscreen card, and disposal cancels pending timers', () => {
  const { presence, calls, tick } = presenceFixture();
  presence.update({ requested: true });
  assert.deepEqual(calls, [true]);
  presence.update({});
  presence.dispose();
  tick();
  assert.deepEqual(calls, [true]);
});

test('cards share three observers per scroll root and entries reach only their own card', () => {
  const calls = [];
  const boxes = [];
  class Observer {
    targets = new Set();
    disconnected = false;
    constructor(callback, options) { this.callback = callback; this.options = options; boxes.push(this); }
    observe(node) { this.targets.add(node); }
    unobserve(node) { this.targets.delete(node); }
    disconnect() { this.disconnected = true; }
  }
  const pool = createTileObserverPool({ IntersectionObserver: Observer, ResizeObserver: Observer });
  const first = inertNode();
  const second = inertNode();
  function observe(tile, name, root) {
    return pool.observe(tile, root, {
      setNear: value => calls.push([name, 'near', value]),
      setInScrollport(inView) {
        syncElementInert(tile, tileCardInert({ inView }));
        calls.push([name, 'visible', inView]);
      },
      updateWidth: () => calls.push([name, 'width']),
    });
  }
  const offFirst = observe(first, 'a', 'strip');
  const offSecond = observe(second, 'b', 'strip');
  const offOther = observe(inertNode(), 'c', 'other');
  assert.equal(TILE_PRELOAD_MARGIN, '80px');
  assert.equal(boxes.length, 6);
  assert.deepEqual(boxes.slice(0, 3).map(entry => entry.options), [
    { root: 'strip', rootMargin: '80px' },
    { root: 'strip', rootMargin: '0px', threshold: [0, 0.001] }, undefined,
  ]);
  assert.deepEqual(boxes[1].targets, new Set([first, second]));
  boxes[0].callback([{ target: first, isIntersecting: true }]);
  boxes[1].callback([
    { target: first, isIntersecting: true, intersectionRatio: 0 },
    { target: second, isIntersecting: true, intersectionRatio: 0.1 },
  ]);
  boxes[2].callback([{ target: second }]);
  assert.equal(first.hasAttribute('inert'), true);
  assert.equal(second.hasAttribute('inert'), false);
  offFirst();
  boxes[0].callback([{ target: first, isIntersecting: false }]);
  assert.deepEqual(boxes[0].targets, new Set([second]));
  assert.equal(boxes[0].disconnected, false);
  offSecond();
  assert.deepEqual(boxes.map(box => box.disconnected), [true, true, true, false, false, false]);
  offOther();
  assert.deepEqual(calls, [['a', 'width'], ['b', 'width'], ['c', 'width'], ['a', 'near', true],
    ['a', 'visible', false], ['b', 'visible', true], ['b', 'width']]);
});

test('prioritizes the first visible tile and user intent, then activates one visible tile per frame', () => {
  const frames = new Map();
  let id = 0;
  const activation = createTileActivationQueue({
    requestAnimationFrame(run) { frames.set(++id, run); return id; },
    cancelAnimationFrame(frame) { frames.delete(frame); },
  });
  function nextFrame() {
    assert.equal(frames.size, 1);
    const [[frame, run]] = frames;
    frames.delete(frame);
    run();
  }
  const calls = [];
  const make = name => createTilePresence(awake => calls.push([name, awake]), { activation });
  const first = make('first');
  const near = make('near');
  const second = make('second');
  const third = make('third');
  const invoked = make('invoked');
  const departed = make('departed');
  const removed = make('removed');
  near.update({ near: true, position: 1 });
  third.update({ visible: true, position: 3 });
  second.update({ visible: true, position: 2 });
  invoked.update({ visible: true, position: 4 });
  departed.update({ visible: true, position: 5 });
  departed.update({});
  removed.update({ near: true, position: 6 });
  removed.dispose();
  first.update({ visible: true, immediate: true });
  invoked.activate();
  assert.deepEqual(calls, [['first', true], ['invoked', true]]);
  nextFrame();
  assert.deepEqual(calls.at(-1), ['second', true]);
  nextFrame();
  assert.deepEqual(calls.at(-1), ['third', true]);
  nextFrame();
  assert.deepEqual(calls.map(([name]) => name), ['first', 'invoked', 'second', 'third', 'near']);
  assert.equal(frames.size, 0);
  departed.update({ near: true, position: 5 });
  assert.equal(frames.size, 1);
  departed.dispose();
  assert.equal(frames.size, 0);
});

test('only the active editor or drag source stays interactive offscreen', () => {
  const offscreen = { hidden: false, modal: false, inView: false, editing: false, dragging: false };
  assert.equal(tileCardInert(offscreen), true);
  assert.equal(tileCardInert({ ...offscreen, inView: true }), false);
  assert.equal(tileCardInert({ ...offscreen, editing: true }), false);
  assert.equal(tileCardInert({ ...offscreen, dragging: true }), false);
  assert.equal(tileCardInert({ ...offscreen, hidden: true, editing: true }), true);
  assert.equal(tileCardInert({ ...offscreen, modal: true, inView: true, dragging: true }), true);
});

test('the narrow tile header resets the native corner margin inside the card breakpoint', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  const narrowLayout = css.match(/@container dsh-st-tile \(max-width: 767px\) \{\n([\s\S]*?)\n\}/)?.[1];
  assert.ok(narrowLayout);
  assert.match(narrowLayout, /\[data-conversation-header-corner\]\s*\{\s*margin-right:\s*0;/);
});

test('prepared references transfer without retaining twice and late errors after release are ignored', async () => {
  let reject;
  let released = 0;
  const reference = { ready: new Promise((_, fail) => { reject = fail; }), release: () => released++ };
  const dispose = retainTileSession({ retain: assert.fail }, 'next', value => assert.equal(value, reference), assert.fail, reference);
  dispose();
  reject(new Error('late'));
  await reference.ready.catch(() => {});
  assert.equal(released, 1);
});
