import { bindingIdValid, parseOrder, parseSessionBindings, SESSION_BINDINGS_KEY, STORAGE_KEY, tileSessionId } from './storage.js';

export function moveTo(order, id, targetId) {
  const from = order.indexOf(id);
  const to = order.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return order;
  const next = order.slice();
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

export function moveBy(order, id, offset) {
  const index = order.indexOf(id);
  return index < 0 ? order : moveTo(order, id, order[index + offset]);
}

export function findSessionTile(order, targets, sessionId) {
  return order.find(anchor => tileSessionId(targets, anchor) === sessionId);
}

export function chooseSessionTile(order, targets, sessionId, freshAnchor) {
  const existing = findSessionTile(order, targets, sessionId);
  if (existing !== undefined) return existing;
  const reusable = Object.keys(targets).find(anchor => !order.includes(anchor) && tileSessionId(targets, anchor) === sessionId);
  if (reusable !== undefined) return reusable;
  const redirectedAnchor = Object.hasOwn(targets, sessionId) && tileSessionId(targets, sessionId) !== sessionId;
  return order.includes(sessionId) || redirectedAnchor ? freshAnchor() : sessionId;
}

export function createSessionBindingStore(getStorage, events) {
  const listeners = new Set();
  let snapshot = { targets: Object.create(null), saveFailed: false };
  try { snapshot.targets = parseSessionBindings(getStorage().getItem(SESSION_BINDINGS_KEY)); }
  catch { snapshot.saveFailed = true; }
  function publish(targets, saveFailed) {
    snapshot = { targets, saveFailed };
    for (const notify of listeners) notify();
  }
  function storageChanged(event) {
    if (event.key !== SESSION_BINDINGS_KEY && event.key !== null) return;
    try {
      const storage = getStorage();
      if (event.storageArea === storage) publish(parseSessionBindings(storage.getItem(SESSION_BINDINGS_KEY)), false);
    } catch { publish(snapshot.targets, true); }
  }
  events?.addEventListener('storage', storageChanged);
  return {
    getSnapshot: () => snapshot,
    subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); },
    sync() {
      if (snapshot.saveFailed) return; // Do not roll back unsaved local work.
      try {
        const targets = parseSessionBindings(getStorage().getItem(SESSION_BINDINGS_KEY));
        const keys = Object.keys(targets);
        if (keys.length !== Object.keys(snapshot.targets).length || keys.some(key => targets[key] !== snapshot.targets[key])) publish(targets, false);
      } catch { publish(snapshot.targets, true); }
    },
    bind(anchor, sessionId) {
      if (!bindingIdValid(anchor) || !bindingIdValid(sessionId) || (snapshot.targets[anchor] === sessionId && !snapshot.saveFailed)) return;
      const targets = Object.assign(Object.create(null), snapshot.targets);
      targets[anchor] = sessionId;
      let saveFailed = false;
      try { getStorage().setItem(SESSION_BINDINGS_KEY, JSON.stringify(targets)); } catch { saveFailed = true; }
      publish(targets, saveFailed);
    },
    dispose() { events?.removeEventListener('storage', storageChanged); listeners.clear(); },
  };
}

export const PANEL_VIEW_KEY = 'dsh-tile-layout:active-panel:v1';

// sessionStorage restores the active panel independently in each tab.
export function rememberTilePanel(layout, getStorage, panelId) {
  let active = false;
  try { active = getStorage().getItem(PANEL_VIEW_KEY) === '1'; } catch { /* Memory-only navigation remains usable. */ }
  if (active) layout.selectPanel(panelId);
  const save = () => {
    const selected = layout.panelInfo.getSnapshot().activePanelId === panelId;
    if (selected === active) return;
    active = selected;
    try { getStorage().setItem(PANEL_VIEW_KEY, active ? '1' : '0'); }
    catch { /* A restricted browser must not break panel navigation. */ }
  };
  const off = layout.panelInfo.subscribe(save);
  save();
  return off;
}

export function createOrderStore(getStorage, events) {
  const listeners = new Set();
  let snapshot = { order: [], saveFailed: false };
  try {
    snapshot.order = parseOrder(getStorage().getItem(STORAGE_KEY));
  } catch {
    snapshot.saveFailed = true;
  }
  function publish(order, saveFailed) {
    if (saveFailed === snapshot.saveFailed && order.length === snapshot.order.length
      && order.every((id, i) => id === snapshot.order[i])) return;
    snapshot = { order, saveFailed };
    for (const notify of listeners) notify();
  }
  function update(operation) {
    const order = operation(snapshot.order);
    if (order === snapshot.order) return;
    let saveFailed = false;
    try {
      getStorage().setItem(STORAGE_KEY, JSON.stringify(order));
    } catch {
      saveFailed = true;
    }
    publish(order, saveFailed);
  }
  function onStorage(event) {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    try {
      const storage = getStorage();
      if (event.storageArea === storage) publish(parseOrder(storage.getItem(STORAGE_KEY)), false);
    } catch {
      publish(snapshot.order, true);
    }
  }
  events?.addEventListener('storage', onStorage);
  return {
    getSnapshot: () => snapshot,
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    sync() {
      if (snapshot.saveFailed) return;
      try { publish(parseOrder(getStorage().getItem(STORAGE_KEY)), false); }
      catch { publish(snapshot.order, true); }
    },
    include: id => update(order => order.includes(id) ? order : [...order, id]),
    prepend: id => update(order => order[0] === id ? order : [id, ...order.filter(value => value !== id)]),
    toggle: id => update(order => order.includes(id) ? order.filter(value => value !== id) : [...order, id]),
    toggleFront: id => update(order => order.includes(id) ? order.filter(value => value !== id) : [id, ...order]),
    move: (id, targetId) => update(order => moveTo(order, id, targetId)),
    step: (id, offset) => update(order => moveBy(order, id, offset)),
    dispose() { events?.removeEventListener('storage', onStorage); listeners.clear(); },
  };
}

function newTileAnchor() {
  return 'tile:' + (globalThis.crypto?.randomUUID?.()
    ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
}

export function createTileSelection(win) {
  const listeners = new Set();
  const getStorage = () => win.localStorage;
  let stores;

  function notify() {
    for (const listener of listeners) listener();
  }
  function sync() {
    stores?.bindings.sync();
    stores?.store.sync();
  }
  function onStorage(event) {
    if (event.key !== STORAGE_KEY && event.key !== SESSION_BINDINGS_KEY && event.key !== null) return;
    try { if (event.storageArea !== getStorage()) return; }
    catch { return; }
    if (stores) sync();
    else notify();
  }
  function subscribe(listener) {
    if (!listeners.size) {
      win.addEventListener('storage', onStorage);
      sync();
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) win.removeEventListener('storage', onStorage);
    };
  }
  function getStores() {
    if (!stores) {
      const store = createOrderStore(getStorage);
      const bindings = createSessionBindingStore(getStorage);
      store.subscribe(notify);
      bindings.subscribe(notify);
      stores = { store, bindings };
    }
    return stores;
  }
  function selectedAnchor(sessionId) {
    if (stores) return findSessionTile(stores.store.getSnapshot().order, stores.bindings.getSnapshot().targets, sessionId);
    // The header can show membership before the editable preferences are needed.
    try {
      const storage = getStorage();
      const order = parseOrder(storage.getItem(STORAGE_KEY));
      if (order.length) return findSessionTile(order, parseSessionBindings(storage.getItem(SESSION_BINDINGS_KEY)), sessionId);
    } catch { /* Storage restrictions still allow an in-memory selection. */ }
    return undefined;
  }
  function update(sessionId, { toggle = false, beforeAdd } = {}) {
    const { store, bindings } = getStores();
    // Another tab may have saved preferences before its storage event arrives.
    sync();
    const order = store.getSnapshot().order;
    const anchor = chooseSessionTile(order, bindings.getSnapshot().targets, sessionId, newTileAnchor);
    if (toggle && order.includes(anchor)) {
      store.toggle(anchor);
    } else {
      beforeAdd?.(anchor);
      bindings.bind(anchor, sessionId);
      store.prepend(anchor);
    }
    return anchor;
  }
  function dispose() {
    win.removeEventListener('storage', onStorage);
    listeners.clear();
    stores?.store.dispose();
    stores?.bindings.dispose();
  }
  return { subscribe, getStores, selectedAnchor, update, dispose };
}
