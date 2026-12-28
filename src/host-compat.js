const tileSlotSpecs = {
  'conversation.header': { kind: 'single', scope: 'session-maybe' },
  'rightbar.session': { kind: 'single', scope: 'session' },
};

export function bridgeTileSlots(slots, slotName, component, report) {
  const disposers = [];
  for (const [name, spec] of Object.entries(tileSlotSpecs)) {
    let restore;
    function reconcile() {
      try {
        if (!slots.entriesOfSlot(name).length) {
          restore?.();
          restore = undefined;
          throw new Error(`Missing slot: ${name}`);
        }
        if (restore) return;
        const entry = slots.entriesOfSlot(slotName).find(candidate => candidate.component === component);
        const children = entry?.children;
        if (!children || Object.isFrozen(entry) || Object.isFrozen(children)) throw new Error('Slot entry is read-only or missing');
        if (name in children) throw new Error(`Already authorized: ${name}`);
        const original = Object.getOwnPropertyDescriptor(children, name);
        // RC.5 checks by key when rendering and enumerates owned declarations on release.
        Object.defineProperty(children, name, { value: spec, writable: true, configurable: true });
        restore = () => {
          if (Object.getOwnPropertyDescriptor(children, name)?.value !== spec) return;
          if (original) Object.defineProperty(children, name, original);
          else delete children[name];
        };
        report(name, true);
      } catch (error) { report(name, false, error); }
    }
    reconcile();
    const unsubscribe = slots.subscribe?.(name, reconcile);
    disposers.push(() => {
      unsubscribe?.();
      restore?.();
      report(name, false);
    });
  }
  return () => { for (const dispose of disposers.reverse()) dispose(); };
}

function wrapTileMethod(service, key, createWrapper) {
  const original = service?.[key];
  if (typeof original !== 'function') throw new Error(`Missing method: ${key}`);
  const own = Object.getOwnPropertyDescriptor(service, key);
  const wrapped = createWrapper(original);
  if (own) Object.defineProperty(service, key, { ...own, value: wrapped });
  else Object.defineProperty(service, key, { value: wrapped, writable: true, configurable: true });
  return () => {
    if (Object.getOwnPropertyDescriptor(service, key)?.value !== wrapped) return;
    if (own) Object.defineProperty(service, key, own);
    else delete service[key];
  };
}

const commandListDelay = 60;

export function installTileCommandsList(commands, counters, {
  schedule = setTimeout, cancel = clearTimeout, isScoped = () => false,
} = {}) {
  const original = Object.getOwnPropertyDescriptor(commands, 'list');
  if (!original?.configurable || typeof original.get !== 'function') {
    throw new Error('remote.commands.list requires a configurable Gateway getter');
  }
  const sessions = new Map();
  let disposed = false;

  function newBatch(invoke, args) {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject, invoke, args };
  }
  function reset(error) {
    for (const entry of sessions.values()) {
      if (entry.timer !== undefined) cancel(entry.timer);
      entry.active?.reject(error);
      entry.trailing?.reject(error);
    }
    sessions.clear();
  }
  function start(id, entry, batch) {
    entry.active = batch;
    function settle(value, failed) {
      if (sessions.get(id) !== entry) return;
      entry.active = undefined;
      const complete = failed ? 'reject' : 'resolve';
      batch[complete](value);
      if (!entry.trailing || failed || value?.ok === false) {
        if (entry.trailing) {
          const error = failed ? value : Object.assign(
            new Error(value.error?.message ?? 'commands.list failed'), { code: value.error?.code });
          entry.trailing.reject(error);
        }
        sessions.delete(id);
        return;
      }
      entry.timer = schedule(() => {
        entry.timer = undefined;
        const next = entry.trailing;
        entry.trailing = undefined;
        ++counters.trailingCommandsListRefreshes;
        start(id, entry, next);
      }, commandListDelay);
    }
    try { Promise.resolve(batch.invoke(...batch.args)).then(value => settle(value, false), error => settle(error, true)); }
    catch (error) { settle(error, true); }
  }
  function getList() {
    // Gateway captures the caller's Context from this receiver on every lookup.
    const receiver = this;
    const invoke = original.get.call(receiver);
    return (...args) => {
      const [id] = args;
      // RC.5's direct call has one SessionId argument. Preserve the native
      // path for context-scoped calls and unsupported argument shapes.
      if (disposed || args.length !== 1 || typeof id !== 'string' || !id || isScoped(receiver)) return invoke(...args);
      const entry = sessions.get(id);
      if (entry) {
        if (entry.trailing) ++counters.coalescedCommandsListCalls;
        else entry.trailing = newBatch(invoke, args);
        return entry.trailing.promise;
      }
      const batch = newBatch(invoke, args);
      const next = {};
      sessions.set(id, next);
      start(id, next, batch);
      return batch.promise;
    };
  }
  Object.defineProperty(commands, 'list', { ...original, get: getList });
  if (Object.getOwnPropertyDescriptor(commands, 'list')?.get !== getList) {
    throw new Error('remote.commands.list replacement descriptor was not installed');
  }
  return {
    reset,
    dispose() {
      disposed = true;
      reset(new Error('dsh-tile-layout: commands.list compatibility disposed'));
      if (Object.getOwnPropertyDescriptor(commands, 'list')?.get === getList) {
        Object.defineProperty(commands, 'list', original);
      }
    },
  };
}

function startsTileTrigger(draft, triggers) {
  if (typeof draft !== 'string') return false;
  const text = draft.trimStart();
  for (const trigger of triggers) if (text.startsWith(trigger)) return true;
  return false;
}

function readTileDraft(win, id) {
  try {
    const draft = JSON.parse(win.localStorage?.getItem(`dsh.conversation.${id}`) ?? 'null')?.draft;
    return typeof draft === 'string' ? [draft] : [draft?.text, draft?.command?.token];
  } catch { return []; }
}

function installTileInputWarmGate(service, {
  active, hasCard, sessions, readDraft, counters, recordError,
}) {
  const live = service.live;
  if (!Array.isArray(live?.sources) || typeof sessions?.retainInfo !== 'function') {
    throw new Error('Missing inputTriggers.live.sources or sessions.retainInfo');
  }
  const sources = new Map();
  const controllers = new Map();
  const deferred = new Map();
  const warmed = new Set();
  const triggers = new Set(['/', '$']);
  const restores = [];
  let disposed = false;
  const onlyTileRetains = info => info?.referenceCount > 0 && info.retainedBy?.tileLayout === info.referenceCount;

  function take(id) {
    const batch = deferred.get(id);
    if (!batch) return;
    deferred.delete(id);
    batch.unsubscribe?.();
    return batch.calls;
  }
  function flush(id) {
    const calls = take(id);
    if (!calls) return;
    for (const [source, call] of calls) {
      if (!sources.has(source)) continue;
      try {
        ++counters.flushedWarms;
        call();
      } catch (error) { recordError('inputTriggerWarmGate.flush', error); }
    }
  }
  function engage(id) {
    if (disposed || !active() || !hasCard(id)) return;
    warmed.add(id);
    flush(id);
  }
  function removeSource(source) {
    sources.get(source)?.();
    sources.delete(source);
    for (const [id, batch] of deferred) {
      batch.calls.delete(source);
      if (!batch.calls.size) take(id);
    }
  }
  function patchSource(source) {
    if (typeof source?.trigger === 'string' && source.trigger) triggers.add(source.trigger);
    if (sources.has(source) || typeof source?.warm !== 'function') return;
    try {
      sources.set(source, wrapTileMethod(source, 'warm', original => function (binding, ...args) {
        const id = binding?.sessionId;
        if (disposed || !active() || !hasCard(id) || warmed.has(id)) return original.call(this, binding, ...args);
        try {
          const retention = sessions.retainInfo(id);
          if (onlyTileRetains(retention.getSnapshot()) && !readDraft(id).some(draft => startsTileTrigger(draft, triggers))) {
            let batch = deferred.get(id);
            if (!batch) {
              batch = { calls: new Map(), unsubscribe: retention.subscribe(() => {
                const snapshot = retention.getSnapshot();
                if (snapshot?.referenceCount === 0) take(id);
                else if (!onlyTileRetains(snapshot)) flush(id);
              }) };
              deferred.set(id, batch);
            }
            if (!batch.calls.has(source)) ++counters.deferredWarms;
            batch.calls.set(source, () => original.call(this, binding, ...args));
            return;
          }
        } catch (error) { recordError('inputTriggerWarmGate.retention', error); }
        engage(id);
        return original.call(this, binding, ...args);
      }));
    } catch (error) { recordError(`inputTriggerWarmGate.source.${source.name ?? 'unknown'}`, error); }
  }
  function patchController(controller) {
    const id = controller?.deps?.sessionId;
    if (disposed || typeof id !== 'string' || controllers.has(controller)) return;
    const group = [];
    function restore() {
      controllers.delete(controller);
      for (const undo of group.reverse()) undo();
    }
    try {
      for (const method of ['toggleSource', 'adjudicate', 'resolveClaim', 'track']) {
        group.push(wrapTileMethod(controller, method, original => function (...args) {
          if (method !== 'track' || (!warmed.has(id) && startsTileTrigger(args[0], triggers))) engage(id);
          return original.apply(this, args);
        }));
      }
      group.push(wrapTileMethod(controller, 'dispose', original => function (...args) {
        restore();
        return original.apply(this, args);
      }));
      controllers.set(controller, restore);
    } catch (error) {
      restore();
      recordError('inputTriggerWarmGate.controller', error);
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const id of deferred.keys()) take(id);
    warmed.clear();
    for (const restore of controllers.values()) restore();
    for (const source of sources.keys()) removeSource(source);
    for (const restore of restores.reverse()) restore();
  }
  try {
    restores.push(wrapTileMethod(service, 'registerSource', original => function (source) {
      const wasWrapped = sources.has(source);
      patchSource(source);
      let unregister;
      try { unregister = original.call(this, source); }
      catch (error) {
        if (!wasWrapped) removeSource(source);
        throw error;
      }
      return () => {
        try { return unregister(); }
        finally { removeSource(source); }
      };
    }));
    restores.push(wrapTileMethod(service, 'sessionOf', original => function (...args) {
      const controller = original.apply(this, args);
      patchController(controller);
      return controller;
    }));
    for (const source of live.sources) patchSource(source);
    for (const controller of live.controllers?.values ?? []) patchController(controller);
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    engage,
    forget(id) {
      if (hasCard(id)) return;
      take(id);
      warmed.delete(id);
    },
    dispose,
  };
}

export function tileResourceSessionId(value, options) {
  const explicit = value?.sessionId ?? options?.sessionId ?? options?.resource?.sessionId ?? options?.params?.sessionId;
  if (typeof explicit === 'string') return explicit;
  const address = typeof value === 'string' ? value : value?.address;
  if (typeof address !== 'string' || !address.startsWith('dsh-resource://')) return undefined;
  try {
    const url = new URL(address);
    // For sidebar chat the resource identifies the child; the tab belongs to its parent.
    if (url.hostname === 'subagentchat') return url.searchParams.get('parent') ?? undefined;
    const [, kind, id] = url.pathname.split('/');
    return url.searchParams.get('sessionId') ?? (kind === 'session' && id ? decodeURIComponent(id) : undefined);
  } catch { return undefined; }
}

const compatSlotKeys = { 'conversation.header': 'slotHeaderBridge', 'rightbar.session': 'slotRightbarBridge' };
const tileRouteEvents = new Set(['pointerdown', 'click', 'keydown', 'contextmenu']);
const tileInputEvents = new Set([
  'pointerdown', 'mousedown', 'touchstart', 'click',
  'keydown', 'beforeinput', 'input', 'compositionstart', 'paste',
]);
const tileCaptureEvents = new Set([...tileRouteEvents, ...tileInputEvents, 'focusin']);
const tileFocusKeys = new Set(['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

export function createTileHostCompat(ctx, win, panel) {
  const slots = ctx.slots;
  const workspace = ctx.uiWorkspace;
  const cards = new Map();
  const pending = new Map();
  const errors = {
    inputTriggerWarmGate: 'Waiting for optional inputTriggers service',
    commandsListCoalescer: 'Waiting for optional remote.commands service',
  };
  const counters = {
    deferredWarms: 0, flushedWarms: 0, coalescedCommandsListCalls: 0, trailingCommandsListRefreshes: 0,
  };
  const submitBindings = new WeakMap();
  const keyboardFocusEvents = new WeakSet();
  const slotListeners = new Set();
  let slotFlags = Object.freeze({ canRenderNativeHeader: false, canRenderNativeRightbar: false });
  const state = {
    slotHeaderBridge: false, slotRightbarBridge: false, layoutIsolation: false,
    rightbarRouting: false, navigationRouting: false,
    inputTriggerWarmGate: false, commandsListCoalescer: false,
  };
  const document = win.document;
  const supportedRightbar = () => typeof sidebar?.adopted?.get === 'function'
    && typeof sidebar.openResourceIn === 'function' && typeof sidebar.openTabIn === 'function';
  let sidebar;
  let inputGate;
  let disposeCommands;
  let menuOwner;
  let eventOwner;
  let eventTimer;
  let keyboardFocusTimer;
  let bypass = 0;
  let disposed = false;

  const active = () => !disposed && ctx.layout.panelInfo?.getSnapshot().activePanelId === panel;
  const adoptedStore = id => sidebar?.adopted?.get(id)?.store;
  function resolveRightbarStore(reference) {
    if (!sidebar) return undefined;
    try {
      // Use the renderer's cache for this Session generation, shared by the
      // expand button and the seat. Resolving it does not render either slot.
      const host = slots.hostFace?.();
      const entry = slots.entriesOfSlot('rightbar.session')[0];
      const binding = host?.scope('session')?.bindingSource(reference).getSnapshot();
      if (entry && binding?.key === reference.sessionId) return host.storeOf(entry, binding);
    } catch (error) { recordError('rightbarStore', error); }
    return adoptedStore(reference.sessionId);
  }
  const report = (key, value, error) => {
    const changed = state[key] !== value;
    state[key] = value;
    if (error) errors[key] = String(error);
    else delete errors[key];
    if (changed && (key === 'slotHeaderBridge' || key === 'layoutIsolation')) {
      slotFlags = Object.freeze({ canRenderNativeHeader: state.slotHeaderBridge, canRenderNativeRightbar: state.layoutIsolation });
      for (const listener of slotListeners) listener();
    }
  };
  function updateRightbarAvailability() {
    // RC.5's seat must accept the occurrence's presentation callbacks
    // before it can run without writing to the global layout.
    const slotReady = state.slotRightbarBridge;
    const supported = supportedRightbar();
    report('layoutIsolation', slotReady && supported,
      slotReady && sidebar && !supported ? 'Missing per-session Rightbar controller' : undefined);
  }
  const recordError = (key, error) => { errors[key] = String(error); };
  const findCard = id => {
    const matches = [...cards.values()].filter(card => card.sessionId === id);
    return matches.includes(eventOwner) ? eventOwner : matches.find(card => card.isVisible()) ?? matches[0];
  };
  const directOwner = target => {
    const anchor = target?.closest?.('[data-tile-session]')?.dataset.tileSession;
    return anchor ? cards.get(anchor) : undefined;
  };
  function portalOwner(target) {
    if (target?.closest?.('[data-context-menu]') && menuOwner?.isVisible()) return menuOwner;
    for (let node = target; node; node = node.parentElement) {
      if (!node.id) continue;
      for (const trigger of document.querySelectorAll('[data-tile-session] [aria-controls], [data-tile-session] [aria-owns]')) {
        const ids = [trigger.getAttribute('aria-controls'), trigger.getAttribute('aria-owns')].join(' ').split(/\s+/);
        if (ids.includes(node.id)) return directOwner(trigger);
      }
    }
    return undefined;
  }
  function markEvent(card) {
    eventOwner = card?.isVisible() ? card : undefined;
    clearTimeout(eventTimer);
    // Native capture and React's delegated bubble listener can have a
    // microtask checkpoint between them. Hold ownership for the event task.
    eventTimer = eventOwner && setTimeout(() => { eventOwner = undefined; }, 0);
  }
  function engageCard(anchor) {
    const card = cards.get(anchor);
    if (card) inputGate?.engage(card.sessionId);
  }
  function capture(event) {
    const { type, target } = event;
    const panelActive = active();
    if (type === 'keydown') {
      clearTimeout(keyboardFocusTimer);
      keyboardFocusTimer = panelActive && tileFocusKeys.has(event.key)
        ? setTimeout(() => { keyboardFocusTimer = undefined; }, 0)
        : undefined;
    }
    // RC.5 can focus its draft editor on mount. Only the first focus after a
    // navigation key, before the next timer, carries keyboard intent.
    if (type === 'focusin' && keyboardFocusTimer !== undefined) {
      clearTimeout(keyboardFocusTimer);
      keyboardFocusTimer = undefined;
      keyboardFocusEvents.add(event);
    }
    const route = tileRouteEvents.has(type);
    const warm = tileInputEvents.has(type) || keyboardFocusEvents.has(event);
    if (!route && !warm) return;
    const owner = panelActive ? directOwner(target) ?? portalOwner(target) : undefined;
    if (owner && warm) engageCard(owner.anchor);
    if (!route) return;
    if (type === 'contextmenu' || target?.closest?.('[data-context-menu-trigger]')) menuOwner = owner;
    else if (type === 'pointerdown' && !target?.closest?.('[data-context-menu]')) menuOwner = undefined;
    markEvent(owner);
  }
  function dispatchRightbar(card, run) {
    const id = card.sessionId;
    card.openRightbar();
    const store = adoptedStore(id);
    if (store && card.liveReference()) {
      store.actions.setExpanded(id, true);
      return run(id);
    }
    const requests = pending.get(card) ?? [];
    requests.push(run);
    pending.set(card, requests);
  }
  function flushRightbar(card) {
    const store = adoptedStore(card.sessionId);
    if (!active() || cards.get(card.anchor) !== card || !store) return false;
    const requests = pending.get(card);
    if (!requests) return true;
    pending.delete(card);
    try {
      store.actions.setExpanded(card.sessionId, true);
      for (const run of requests) {
        try { run(card.sessionId); }
        catch (error) { recordError('rightbarDispatch', error); }
      }
    } catch (error) { recordError('rightbarDispatch', error); }
    return true;
  }
  function bypassMain(fn) {
    bypass++;
    try { return fn(); }
    finally { bypass--; }
  }

  function installGroup(restores, key, setup) {
    const group = [];
    try {
      setup((service, method, factory) => group.push(wrapTileMethod(service, method, factory)));
      restores.push(...group);
      report(key, true);
    } catch (error) {
      for (const restore of group.reverse()) restore();
      report(key, false, error);
    }
  }

  function bindInputTriggers(service) {
    let gate;
    try {
      gate = installTileInputWarmGate(service, {
        active, sessions: ctx.sessions, counters, recordError,
        hasCard: id => typeof id === 'string' && [...cards.values()].some(card => card.sessionId === id),
        readDraft: id => readTileDraft(win, id),
      });
      inputGate = gate;
      report('inputTriggerWarmGate', true);
    } catch (error) { report('inputTriggerWarmGate', false, error); }
    return () => {
      if (!gate || inputGate !== gate) return;
      inputGate = undefined;
      gate.dispose();
      report('inputTriggerWarmGate', false, 'Waiting for optional inputTriggers service');
    };
  }

  function bindCommands(scope) {
    let list, off;
    try {
      list = installTileCommandsList(scope.remote.commands, counters, {
        isScoped: receiver => ctx.sessions?.scopeOf?.(receiver.ctx) !== undefined,
      });
      off = scope.on('connection/reset', () => {
        list.reset(new Error('dsh-tile-layout: commands.list connection reset'));
      }, { prepend: true });
      report('commandsListCoalescer', true);
    } catch (error) {
      list?.dispose();
      report('commandsListCoalescer', false, error);
      return () => {};
    }
    const dispose = () => {
      if (disposeCommands !== dispose) return;
      disposeCommands = undefined;
      off?.();
      list.dispose();
      report('commandsListCoalescer', false, 'Waiting for optional remote.commands service');
    };
    disposeCommands = dispose;
    return dispose;
  }

  function bindCardSubmit(card, inputActions) {
    if (!inputActions) return;
    const existing = submitBindings.get(inputActions);
    let binding = existing;
    if (!binding) {
      try {
        const restore = wrapTileMethod(inputActions, 'submit', original => function (...args) {
          inputGate?.engage(card.sessionId);
          return original.apply(this, args);
        });
        binding = { count: 0, restore };
        submitBindings.set(inputActions, binding);
      } catch (error) {
        recordError('inputTriggerWarmGate.submit', error);
        return;
      }
    }
    ++binding.count;
    return () => {
      if (--binding.count) return;
      submitBindings.delete(inputActions);
      binding.restore();
    };
  }

  function bindRightbar(service) {
    const restores = [];
    sidebar = service;
    installGroup(restores, 'rightbarRouting', wrap => {
      if (!supportedRightbar()) throw new Error('Missing per-session Rightbar controller');
      for (const method of ['openResource', 'openTab']) {
        const scopedMethod = service[`${method}In`];
        wrap(service, method, original => function (...args) {
          const card = active() && compat.canRenderNativeRightbar
            ? findCard(tileResourceSessionId(...args)) ?? eventOwner : undefined;
          if (card && cards.get(card.anchor) === card) return dispatchRightbar(card, id => scopedMethod.call(this, id, ...args));
          return original.apply(this, args);
        });
      }
      wrap(service, 'openTabIn', original => function (id, kind, options) {
        // The opener reads tabsIn and binds the terminal before this call stack
        // ends. Adopt the store synchronously, even when the seat is still lazy.
        const card = active() && compat.canRenderNativeRightbar && kind === 'terminal' && options?.params?.terminalId
          ? findCard(id) : undefined;
        const reference = card?.liveReference();
        if (reference && (adoptedStore(id) || resolveRightbarStore(reference))) card.openRightbar();
        return original.call(this, id, kind, options);
      });
    });
    updateRightbarAvailability();
    return () => {
      sidebar = undefined;
      pending.clear();
      for (const restore of restores.reverse()) restore();
      report('rightbarRouting', false);
      updateRightbarAvailability();
    };
  }

  function install() {
    const restores = [];
    installGroup(restores, 'navigationRouting', wrap => {
      wrap(workspace, 'openSession', original => function (target) {
        if (active() && !bypass && eventOwner && cards.get(eventOwner.anchor) === eventOwner) {
          return eventOwner.navigate(target);
        }
        return original.call(this, target);
      });
    });
    // The Conversation factory captures openWorkspace. Keep its draft-move
    // callback and resolve the next blank without invoking replaceMain.
    installGroup(restores, 'workspaceRouting', wrap => {
      if (typeof workspace?.connectWorkspace !== 'function') throw new Error('Missing connectWorkspace');
      wrap(workspace, 'openWorkspace', original => function (id, beforeOpen, options) {
        const card = eventOwner;
        if (!active() || bypass || !card || cards.get(card.anchor) !== card) return original.call(this, id, beforeOpen, options);
        return card.openWorkspace(id, beforeOpen, options);
      });
    });
    for (const type of tileCaptureEvents) document.addEventListener(type, capture, true);
    const describe = () => Object.freeze({
      ...state, counters: Object.freeze({ ...counters }), errors: Object.freeze({ ...errors }),
    });
    const diagnostics = Object.getOwnPropertyDescriptor(win, '__dshTileCompat__');
    try {
      Object.defineProperty(win, '__dshTileCompat__', { configurable: true, get: () => describe });
      const installed = Object.getOwnPropertyDescriptor(win, '__dshTileCompat__');
      restores.push(() => {
        if (Object.getOwnPropertyDescriptor(win, '__dshTileCompat__')?.get !== installed.get) return;
        if (diagnostics) Object.defineProperty(win, '__dshTileCompat__', diagnostics);
        else delete win.__dshTileCompat__;
      });
    } catch (error) { recordError('diagnostics', error); }
    return () => {
      disposed = true;
      for (const type of tileCaptureEvents) document.removeEventListener(type, capture, true);
      clearTimeout(eventTimer);
      clearTimeout(keyboardFocusTimer);
      eventOwner = undefined;
      menuOwner = undefined;
      inputGate?.dispose();
      inputGate = undefined;
      disposeCommands?.();
      cards.clear();
      pending.clear();
      for (const restore of restores.reverse()) restore();
      for (const key of Object.keys(state)) state[key] = false;
    };
  }

  const compat = {
    install,
    bindRightbar,
    bindInputTriggers,
    bindCommands,
    bindCardSubmit,
    engageCard,
    bridge(slotName, component) {
      if (!slots?.entriesOfSlot) {
        for (const key of Object.values(compatSlotKeys)) report(key, false, 'Missing entriesOfSlot');
        return () => {};
      }
      return bridgeTileSlots(slots, slotName, component, (name, value, error) => {
        if (name === 'rightbar.session') {
          report(compatSlotKeys[name], value, sidebar ? error : undefined);
          updateRightbarAvailability();
        } else report(compatSlotKeys[name], value, error);
      });
    },
    subscribeSlots(listener) {
      slotListeners.add(listener);
      return () => slotListeners.delete(listener);
    },
    getSlotFlags: () => slotFlags,
    get canRenderNativeHeader() { return state.slotHeaderBridge; },
    get canRenderNativeRightbar() { return state.layoutIsolation; },
    registerCard(card) {
      cards.set(card.anchor, card);
      return () => {
        if (cards.get(card.anchor) === card) cards.delete(card.anchor);
        inputGate?.forget(card.sessionId);
        pending.delete(card);
        if (menuOwner === card) menuOwner = undefined;
      };
    },
    displayedSessionOf(anchor) { return cards.get(anchor)?.sessionId; },
    hasOtherCardSession(anchor, id) {
      return [...cards.values()].some(card => card.anchor !== anchor && (card.sessionId === id || card.rootSessionId === id));
    },
    captureCard(anchor, event) {
      // React portals retain their logical ancestor even beyond the card DOM.
      const card = cards.get(anchor);
      if (active() && card) {
        if (tileInputEvents.has(event.type) || keyboardFocusEvents.has(event.nativeEvent)) engageCard(anchor);
        if (!tileRouteEvents.has(event.type)) return;
        if (event.type === 'contextmenu' || event.target?.closest?.('[data-context-menu-trigger]')) menuOwner = card;
        markEvent(card);
      }
    },
    runWithMainNavigationBypass: bypassMain,
    adoptedStore,
    resolveRightbarStore,
    subscribeRightbarSlot: listener => slots.subscribe?.('rightbar.session', listener),
    flushRightbar,
    revealRightbar(card) {
      if (state.layoutIsolation) dispatchRightbar(card, () => {});
    },
    rightbarOwner(card, syncPresentation) {
      let autoFullscreen = false;
      let canSplitPane = () => true;
      const id = card.sessionId;
      const actions = () => adoptedStore(id)?.actions;
      return {
        syncPresentation: (first, second) => {
          const hasSession = typeof first === 'string';
          if (hasSession && first !== id) return;
          const presentation = hasSession ? second : first;
          if (!presentation || typeof presentation !== 'object') return;
          if (hasSession) autoFullscreen = Boolean(presentation.shown && presentation.fullscreen && !presentation.track);
          syncPresentation(presentation);
        },
        reportAutoFullscreen: value => { autoFullscreen = value; },
        measureRoom: rule => { canSplitPane = rule; },
        openTab: (kind, options) => sidebar?.openTabIn?.(id, kind, options),
        splitPane: paneId => { if (canSplitPane(paneId)) actions()?.splitPane(id, paneId); },
        toggleFullscreen: () => {
          const store = adoptedStore(id);
          const layout = store?.getSnapshot().bySession[id]?.layout;
          if (!layout?.expanded) return;
          if (autoFullscreen) store.actions.setExpanded(id, false);
          store.actions.setMode(id, layout.mode === 'fullscreen' || autoFullscreen ? 'push' : 'fullscreen');
        },
      };
    },
  };
  return compat;
}
