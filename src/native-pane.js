import { sessionAvailability, tileSessionId } from './state.js';

export const TILE_SESSION_SLOT = 'tileLayout.session';
export const TILE_PANE_SLOT = 'tileLayout.pane';
export const TILE_PRELOAD_MARGIN = '80px';
export const TILE_IDLE_DELAY_MS = 12_000;

export function tileConversationPhase(sessionId, session, conversation, summaryBlank) {
  const active = session && conversation && (conversation.activeTargets.size > 0
    || (!session.blank && !session.awaitingFirstTurn) || session.running);
  const blank = !active && !(session && conversation && session.promptAttempted);
  const settling = sessionId !== undefined && blank && session?.openState === 'loading' && summaryBlank !== true;
  const hero = sessionId === undefined || (blank && (session?.openState === 'open' || summaryBlank === true));
  return { phase: settling ? 'settling' : hero ? 'hero' : 'active', hero };
}

export function tileMustStayMounted({ running, pendingInteraction, submitting, rightbarOpen, terminalActive, editing, focused }) {
  return Boolean(running || pendingInteraction || submitting || rightbarOpen || terminalActive || editing || focused);
}

export function createTileActivationQueue(win) {
  const pending = new Map();
  const request = win.requestAnimationFrame?.bind(win) ?? (run => setTimeout(run, 16));
  const cancel = win.cancelAnimationFrame?.bind(win) ?? clearTimeout;
  let frame;
  function scheduleFrame() {
    if (frame !== undefined || !pending.size) return;
    frame = request(() => {
      frame = undefined;
      let next;
      for (const [run, priority] of pending) {
        if (!next || (priority.visible && !next.priority.visible)
          || (priority.visible === next.priority.visible && priority.position < next.priority.position)) {
          next = { run, priority };
        }
      }
      pending.delete(next.run);
      try { next.run(); }
      finally { scheduleFrame(); }
    });
  }
  return {
    schedule(run, priority) { pending.set(run, priority); scheduleFrame(); },
    cancel(run) {
      pending.delete(run);
      if (pending.size || frame === undefined) return;
      cancel(frame);
      frame = undefined;
    },
  };
}

export function createTilePresence(onChange, {
  delay = TILE_IDLE_DELAY_MS, schedule = setTimeout, cancel = clearTimeout, activation,
} = {}) {
  let awake = false;
  let wasNear = false;
  let queued = false;
  let timer;
  let disposed = false;
  function stopTimer() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  }
  function setAwake(next) {
    if (awake === next || disposed) return;
    awake = next;
    onChange(next);
  }
  function wake() {
    queued = false;
    setAwake(true);
  }
  function cancelWake() {
    if (queued) activation.cancel(wake);
    queued = false;
  }
  return {
    update({ near, visible, held, requested, immediate, position = 0 }) {
      if (disposed) return;
      if (!awake) {
        if (requested || (immediate && visible) || (!activation && (visible || (near && !wasNear)))) {
          cancelWake();
          wake();
        } else if (visible || (near && (!wasNear || queued))) {
          queued = true;
          activation.schedule(wake, { visible: Boolean(visible), position });
        } else cancelWake();
      }
      wasNear = near;
      if (!awake || visible || held || requested) { stopTimer(); return; }
      if (timer !== undefined) return;
      timer = schedule(() => {
        timer = undefined;
        setAwake(false);
      }, delay);
    },
    activate() { cancelWake(); wake(); },
    dispose() { disposed = true; stopTimer(); cancelWake(); },
  };
}

export function syncElementInert(node, inert) {
  // Older React hosts drop a boolean inert prop.
  node.inert = inert;
  if (inert) node.setAttribute('inert', '');
  else node.removeAttribute('inert');
}

export function tileCardInert({ hidden, modal, inView, editing, dragging }) {
  return hidden || modal || (!inView && !editing && !dragging);
}

export function createTileObserverPool({ IntersectionObserver, ResizeObserver }) {
  const roots = new Map();
  const makeObserver = (Observer, options, handlers, notify) => Observer && new Observer(entries => {
    for (const entry of entries) {
      const callback = handlers.get(entry.target);
      if (callback) notify(callback, entry);
    }
  }, options);

  return {
    observe(node, root, { setNear, setInScrollport, updateWidth }) {
      let group = roots.get(root);
      if (!group) {
        const handlers = new Map();
        const near = makeObserver(IntersectionObserver, { root, rootMargin: TILE_PRELOAD_MARGIN }, handlers,
          (card, entry) => card.setNear(entry.isIntersecting));
        const scrollport = makeObserver(IntersectionObserver, { root, rootMargin: '0px', threshold: [0, 0.001] }, handlers,
          (card, entry) => card.setInScrollport(entry.isIntersecting && entry.intersectionRatio > 0));
        const resize = makeObserver(ResizeObserver, undefined, handlers, card => card.updateWidth());
        group = { handlers, observers: [near, scrollport, resize].filter(Boolean) };
        roots.set(root, group);
      }
      const callbacks = { setNear, setInScrollport, updateWidth };
      group.handlers.set(node, callbacks);
      for (const observer of group.observers) observer.observe(node);
      if (!IntersectionObserver) { setNear(true); setInScrollport(true); }
      updateWidth();
      return () => {
        if (group.handlers.get(node) !== callbacks) return;
        group.handlers.delete(node);
        for (const observer of group.observers) observer.unobserve(node);
        if (group.handlers.size) return;
        for (const observer of group.observers) observer.disconnect();
        roots.delete(root);
      };
    },
  };
}

export function retainTileSession(sessions, target, onReference, onError, preparedReference) {
  let reference;
  let active = true;
  try {
    reference = preparedReference ?? sessions.retain(target, { source: 'tileLayout' });
    onReference(reference);
    void reference.ready.catch(error => { if (active) onError(error); });
  } catch (error) { onError(error); }
  return () => { active = false; reference?.release(); };
}

export function observeTileRightbar(compat, reference, onExpanded) {
  let unwatch;
  function watch() {
    unwatch?.();
    const store = compat.resolveRightbarStore(reference);
    let expanded = false;
    function check() {
      const next = store?.getSnapshot().bySession[reference.sessionId]?.layout.expanded ?? false;
      if (next && !expanded) onExpanded();
      expanded = next;
    }
    unwatch = store?.subscribe(check);
    check();
  }
  const unsubscribe = compat.subscribeRightbarSlot(watch);
  watch();
  return () => { unsubscribe?.(); unwatch?.(); };
}

export function watchTileRootBinding(bindings, readRoot, request) {
  let root = readRoot();
  return bindings.subscribe(() => {
    const next = readRoot();
    if (next === root) return;
    root = next;
    ++request.current;
  });
}

export async function connectTileWorkspace(ctx, compat, bindings, { anchor, root, request, workspaceId, options }, commit) {
  const readRoot = () => tileSessionId(bindings.getSnapshot().targets, anchor);
  bindings.sync();
  if (readRoot() !== root) return;
  const sequence = ++request.current;
  const isCurrent = () => request.current === sequence && readRoot() === root;
  let nextId = await ctx.uiWorkspace.connectWorkspace(workspaceId, options);
  // Storage may already contain the new root before its event reaches this window.
  bindings.sync();
  if (!isCurrent()) return;
  if (compat.hasOtherCardSession(anchor, nextId)) {
    nextId = await ctx.sessions.create({ workspaceId, ...options });
    bindings.sync();
  }
  if (isCurrent()) commit(nextId, isCurrent);
}

function sessionTargetId(target) {
  return typeof target === 'string' ? target : target?.childSessionId;
}

const collapsedTileRightbar = Object.freeze({ shown: false, fullscreen: false, track: false });
const noTileSubscription = () => () => {};
const emptyTileReference = () => null;
const noTileInput = () => false;
const tileActiveTerminal = '[data-terminal] [data-state="running"], [data-terminal] [data-running="true"]';
const readTileRow = (byId, id) => Object.hasOwn(byId, id) ? byId[id] : undefined;

export function createNativeTileComponents(React, ctx, compat, bindings, { Button, PaneMessage, TileLineage, statusLabels }) {
  const { createElement: h, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React;
  const sessions = ctx.sessions;
  const terminalService = ctx.get?.('webTerminals');
  const win = typeof window === 'undefined' ? globalThis : window;
  const observers = createTileObserverPool(win);
  const activation = createTileActivationQueue(win);

  class TileContentBoundary extends React.Component {
    constructor(props) { super(props); this.state = { failed: false }; }
    static getDerivedStateFromError() { return { failed: true }; }
    componentDidCatch(error) { console.warn('[dsh-tile-layout] Native conversation failed', error); }
    render() {
      const { children, retry, t } = this.props;
      return this.state.failed ? h(PaneMessage, { text: t('nativeLoadError'), retry, t }) : children;
    }
  }

  function TileRightbar({ card, renderSlot, width, onPresentation, onRetainedTabs }) {
    const owner = useMemo(() => compat.rightbarOwner(card, onPresentation), [card, onPresentation]);
    const retainedTabs = useRef(0);
    const [store, setStore] = useState(undefined);
    const retainTab = useCallback((_tabId, signal) => {
      if (signal.aborted) return () => {};
      let held = true;
      onRetainedTabs(++retainedTabs.current > 0);
      function release() {
        if (!held) return;
        held = false;
        signal.removeEventListener('abort', release);
        onRetainedTabs(--retainedTabs.current > 0);
      }
      signal.addEventListener('abort', release, { once: true });
      return release;
    }, [onRetainedTabs]);

    useLayoutEffect(() => {
      // Slot store adoption happens during the seat's render. Flush only once
      // the seat commits, including requests made before a store existed.
      let timer;
      let attempts = 0;
      function commit() {
        const adopted = compat.adoptedStore(card.sessionId);
        if (adopted && compat.flushRightbar(card)) setStore(adopted);
        else if (++attempts < 10) timer = setTimeout(commit, 50);
      }
      commit();
      return () => { clearTimeout(timer); onRetainedTabs(false); };
    }, [card, onRetainedTabs]);
    const subscribe = useCallback(listener => store?.subscribe(listener) ?? noTileSubscription(), [store]);
    const getSnapshot = useCallback(() => store?.getSnapshot(), [store]);
    const snapshot = useSyncExternalStore(subscribe, getSnapshot);
    const layout = snapshot?.bySession[card.sessionId]?.layout;
    const tabs = layout?.tabs;
    const floating = Boolean(layout?.floats?.length);
    useEffect(() => {
      const terminals = Object.values(tabs ?? {}).filter(tab => tab.kind === 'terminal');
      card.setRightbarActivity(floating || terminals.length > 0);
      const unwatch = terminals.length > 0 && terminalService?.watch?.(card.sessionId, entries => {
        const running = terminals.some(tab => {
          const bound = terminalService.boundTerminal?.(card.sessionId, tab.contentId);
          return bound === undefined || entries.some(entry => entry.id === bound && entry.state === 'running');
        });
        card.setRightbarActivity(floating || running);
      });
      return () => { if (unwatch) unwatch(); card.setRightbarActivity(false); };
    }, [card, tabs, floating]);

    return h('div', { className: 'dsh-st-rightbar', 'data-tile-rightbar': '' },
      renderSlot('rightbar.session', {
        ...owner, width: Math.max(1, Math.min(Math.round(width * 0.42), 420)),
        viewportWidth: width, canShow: true, active: true, retainTab,
      }));
  }

  function ScopedPane({
    card, summaryBlank, title, status, t, width, rightbarMounted, presentation, onPresentation, onRetainedTabs,
    retry, failed, sessionId, useSession, useConversation, useInput = noTileInput, inputActions, renderSlot, renderFactorySlot,
  }) {
    // These selectors belong to the explicit SessionProvider above this slot.
    const session = useSession(value => value);
    const conversation = useConversation(value => value);
    const submitting = useInput(value => ['adjudicating', 'submitting', 'sending'].includes(value?.phase));
    useLayoutEffect(() => compat.bindCardSubmit(card, inputActions), [card, inputActions]);
    useLayoutEffect(() => {
      if (!submitting) return;
      card.setSubmitting(true);
      compat.engageCard(card.anchor);
      return () => card.setSubmitting(false);
    }, [card, submitting]);
    const { phase, hero } = tileConversationPhase(sessionId, session, conversation, summaryBlank);
    const { canRenderNativeHeader: nativeHeader, canRenderNativeRightbar: nativeRightbar } =
      useSyncExternalStore(compat.subscribeSlots, compat.getSlotFlags);
    const showContent = hero || (!failed && session?.openState !== 'error');
    const syncChatInert = useCallback(node => {
      if (node) syncElementInert(node, presentation.fullscreen);
    }, [presentation.fullscreen]);
    function expand(event) {
      if (nativeRightbar && event.target.closest?.('[data-sidebar-right-expand]')) card.openRightbar();
    }
    return h('div', {
      className: 'dsh-st-native', 'data-phase': phase, 'data-native-rightbar': nativeRightbar || undefined,
      'data-rightbar-open': presentation.shown || undefined,
      'data-rightbar-fullscreen': presentation.fullscreen || undefined,
      'data-rightbar-track': presentation.track || undefined,
    },
    h('div', { ref: syncChatInert, className: 'dsh-st-native-chat' },
      h('div', { className: 'dsh-st-native-header', onClickCapture: expand },
        nativeHeader ? renderSlot('conversation.header', {}) : h('div', { className: 'dsh-st-fallback-header' },
          h('strong', { title }, title), h('span', { className: 'dsh-st-session-status', 'data-status': status }, t(statusLabels[status])),
          h(Button, { icon: 'rightbar', label: t(nativeRightbar ? 'openRightbar' : 'rightbarUnavailable'),
            disabled: !nativeRightbar || presentation.shown, onClick: () => compat.revealRightbar(card) }))),
      showContent ? renderFactorySlot('conversation.content', {
        variant: 'main', phase, hero, onWorkspaceSelected: card?.openWorkspace,
      })
        : h(PaneMessage, { text: t('nativeLoadError'), retry, t })),
    rightbarMounted && nativeRightbar && h(TileRightbar, {
      card, renderSlot, width, onPresentation, onRetainedTabs,
    }));
  }

  const TileCard = React.memo(function TileCard({
    anchor, mobile, hidden, modal, scrollRoot, position, measured, dragging, drop, actions,
    reorderable, canGoBack, canGoForward, useSessions, useSessionStatus, workspaceOf, archived, ready, t, SessionProvider, renderSlot
  }) {
    const readRoot = useCallback(() => tileSessionId(bindings.getSnapshot().targets, anchor), [anchor]);
    const root = useSyncExternalStore(bindings.subscribe, readRoot);
    const [navigation, setNavigation] = useState();
    const target = navigation?.root === root ? navigation.target : root;
    const id = sessionTargetId(target);
    const title = useSessions(state => readTileRow(state.byId, id)?.displayTitle) || t('untitled');
    const summaryBlank = useSessions(state => readTileRow(state.byId, id)?.blank);
    const unavailable = useSessions(state => {
      const row = readTileRow(state.byId, id);
      if (typeof target === 'string') return sessionAvailability(row, archived.has(id), ready);
      if (archived.has(id)) return 'archived';
      return row?.formatStatus === 'migration-required' ? 'migration' : null;
    });
    const catalogRunning = useSessionStatus(state => state.get(id)?.running === true);
    const pendingInteraction = useSessionStatus(state => state.get(id)?.pendingInteraction != null);
    const status = pendingInteraction ? 'waiting' : catalogRunning ? 'running' : unavailable ? 'unknown' : 'idle';
    const node = useRef(null);
    const prepared = useRef(null);
    const ownedReference = useRef(null);
    const request = useRef(0);
    const workspaceSource = useRef();
    const [near, setNear] = useState(false);
    const [inScrollport, setInScrollport] = useState(false);
    const [awake, setAwake] = useState(false);
    const [attempt, retryAttempt] = useState(0);
    const [retained, setRetained] = useState(null);
    const [error, setError] = useState(null);
    const [rightbarFor, setRightbarFor] = useState(null);
    const [rightbarPresentation, setPresentation] = useState(null);
    const [retainedTabs, setRetainedTabs] = useState(false);
    const [rightbarActivity, setRightbarActivity] = useState(false);
    const [focused, setFocused] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [width, setWidth] = useState(768);
    const inView = !hidden && (mobile || inScrollport);
    const inert = tileCardInert({ hidden, modal, inView, editing: focused, dragging });
    const inViewRef = useRef(inView);
    const presence = useRef(null);
    const reference = retained?.target === target && retained.attempt === attempt && awake && !unavailable
      && retained.reference === ownedReference.current ? retained.reference : undefined;
    const binding = reference?.binding.session;
    const subscribeBinding = useCallback(listener => binding?.subscribe(listener) ?? noTileSubscription(), [binding]);
    const readBinding = useCallback(() => binding?.getSnapshot(), [binding]);
    const localSession = useSyncExternalStore(subscribeBinding, readBinding);
    const { canRenderNativeRightbar } = useSyncExternalStore(compat.subscribeSlots, compat.getSlotFlags);
    const rightbarMounted = canRenderNativeRightbar && rightbarFor === id;
    const presentation = canRenderNativeRightbar && rightbarPresentation?.id === id
      ? rightbarPresentation : collapsedTileRightbar;
    const failed = error?.target === target && error.attempt === attempt;
    const held = tileMustStayMounted({
      running: catalogRunning || localSession?.running,
      pendingInteraction,
      submitting: submitting || localSession?.awaitingFirstTurn || localSession?.pendingSubmissions?.length,
      rightbarOpen: presentation.shown,
      terminalActive: retainedTabs || rightbarActivity || Boolean(node.current?.querySelector(tileActiveTerminal)),
      focused: focused && !hidden && !modal,
    });

    const resetRightbar = useCallback(() => {
      setRightbarFor(null);
      setPresentation(null);
      setRetainedTabs(false);
      setRightbarActivity(false);
    }, []);
    useLayoutEffect(() => watchTileRootBinding(bindings, readRoot, request), [readRoot]);
    useLayoutEffect(() => {
      if (!canRenderNativeRightbar) resetRightbar();
      else if (reference) return observeTileRightbar(compat, reference, () => setRightbarFor(id));
    }, [canRenderNativeRightbar, reference, id, resetRightbar]);
    useLayoutEffect(() => { inViewRef.current = inView && !modal; }, [inView, modal]);
    useLayoutEffect(() => { syncElementInert(node.current, inert); }, [inert]);
    useLayoutEffect(() => {
      const lifecycle = createTilePresence(next => {
        setAwake(next);
        if (!next) setRightbarFor(null);
      }, { activation });
      presence.current = lifecycle;
      return () => { lifecycle.dispose(); presence.current = null; };
    }, []);
    useLayoutEffect(() => {
      presence.current.update({
        near: near && !hidden, visible: inView, held, requested: rightbarMounted && !reference && !failed,
        immediate: focused || mobile || position === 0, position,
      });
    }, [near, inView, hidden, awake, held, rightbarMounted, reference, failed, focused, mobile, position]);
    useEffect(() => observers.observe(node.current, scrollRoot.current, {
      setNear,
      setInScrollport,
      updateWidth() { const next = node.current?.clientWidth; if (next > 0) setWidth(next); },
    }), [scrollRoot]);
    useLayoutEffect(() => () => {
      ++request.current;
      prepared.current?.release();
      prepared.current = null;
    }, []);
    const navigate = useCallback(next => {
      const nextId = sessionTargetId(next);
      if (typeof nextId !== 'string' || nextId === id) return;
      ++request.current;
      prepared.current?.release();
      prepared.current = null;
      const address = typeof next === 'string' ? sessions.subagentAddress?.(nextId) : next;
      resetRightbar();
      setNavigation({ root, target: address ?? next });
    }, [id, root, resetRightbar]);

    const openWorkspace = useCallback((workspaceId, beforeOpen, options) => connectTileWorkspace(
      ctx, compat, bindings, { anchor, root, request, workspaceId, options }, (nextId, isCurrent) => {
        if (nextId === id) { beforeOpen?.(nextId); return; }
        const next = sessions.retain(nextId, { source: 'tileLayout' });
        // Keep the exact generation alive between the factory's draft handoff and the next commit.
        void next.ready.catch(() => {});
        let committed = false;
        try {
          if (!isCurrent()) return;
          beforeOpen?.(nextId);
          if (!isCurrent()) return;
          prepared.current?.release();
          prepared.current = next;
          resetRightbar();
          setNavigation({ root: nextId, target: nextId });
          bindings.bind(anchor, nextId);
          committed = true;
        } finally {
          if (!committed) {
            if (prepared.current === next) prepared.current = null;
            next.release();
          }
        }
      }), [anchor, root, id, resetRightbar]);
    workspaceSource.current = openWorkspace;
    const card = useMemo(() => ({
      anchor, rootSessionId: root, sessionId: id, isVisible: () => inViewRef.current,
      liveReference: () => ownedReference.current?.sessionId === id ? ownedReference.current : undefined,
      navigate, openWorkspace: (...args) => workspaceSource.current(...args),
      openRightbar: () => setRightbarFor(id), setRightbarActivity, setSubmitting,
    }), [anchor, root, id, navigate]);
    useLayoutEffect(() => compat.registerCard(card), [card]);
    useLayoutEffect(() => {
      if (!awake || unavailable) return;
      const next = prepared.current?.sessionId === id ? prepared.current : undefined;
      if (next) prepared.current = null;
      const release = retainTileSession(sessions, target,
        reference => { ownedReference.current = reference; setRetained({ reference, target, attempt }); },
        error => {
          console.warn('[dsh-tile-layout] Session opening failed', error);
          setError({ target, attempt });
        }, next);
      return () => { ownedReference.current = null; release(); };
    }, [target, id, awake, unavailable, attempt]);
    const onPresentation = useCallback(({ shown, fullscreen, track }) => {
      setPresentation(previous => previous && previous.id === id && previous.shown === shown
        && previous.fullscreen === (shown && fullscreen) && previous.track === track
        ? previous : { id, shown, fullscreen: shown && fullscreen, track });
    }, [id]);
    const retry = () => { setError(null); retryAttempt(value => value + 1); };
    const capture = event => {
      compat.captureCard(anchor, event);
      if ((event.type === 'pointerdown' || event.type === 'click' || event.type === 'focus')
        && inViewRef.current && !unavailable) presence.current?.activate();
    };

    return h('article', {
      ref: node, className: 'dsh-st-pane', 'data-tile-session': anchor, 'data-dragging': dragging || undefined,
      'data-drop': drop || undefined, 'aria-label': title, hidden,
      style: measured ? { gridColumn: 2 * position + 1, gridRow: 1 } : undefined,
      onPointerDownCapture: capture, onClickCapture: capture, onKeyDownCapture: capture, onContextMenuCapture: capture,
      onFocusCapture: event => { capture(event); setFocused(true); },
      onBlurCapture: event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      },
      onDragOver: event => actions.dragOver(anchor, event),
      onDrop: event => actions.drop(anchor, event),
    },
    h('div', { className: 'dsh-st-pane-head' },
      !mobile && reorderable && h(Button, {
        className: 'dsh-st-grip', icon: 'grip', label: t('drag'), draggable: true,
        onDragStart: event => actions.startDrag(anchor, event),
        onDragEnd: actions.endDrag,
        onKeyDown: event => actions.step(anchor, event),
      }),
      h(TileLineage, { sessionId: root, displayedId: id, workspaceOf, title, t, sessions, useSessions, useSessionStatus, navigate }),
      mobile && reorderable && h('span', { className: 'dsh-st-mobile-nav' },
        h(Button, { icon: 'prev', label: t('prev'), disabled: !canGoBack, onClick: () => actions.navigate(anchor, -1) }),
        h(Button, { icon: 'next', label: t('next'), disabled: !canGoForward, onClick: () => actions.navigate(anchor, 1) })),
      (unavailable === null || unavailable === 'migration') && h(Button, {
        icon: 'open', label: t('open'), onClick: () => compat.runWithMainNavigationBypass(() => ctx.uiWorkspace.openSession(target)),
      }),
      h(Button, { icon: 'close', label: t('remove'), onClick: () => actions.remove(anchor) })),
    h('div', { className: 'dsh-st-pane-body' },
      unavailable ? h(PaneMessage, { text: t(unavailable), busy: unavailable === 'loading', t })
        : reference ? h(TileContentBoundary, { key: `${id}:${attempt}`, retry, t },
          h(SessionProvider, { session: reference, empty: emptyTileReference },
            renderSlot(TILE_SESSION_SLOT, { card, summaryBlank, title, status, t, width, rightbarMounted, presentation,
              onPresentation, onRetainedTabs: setRetainedTabs, retry, failed })))
          : h(PaneMessage, { text: t(failed ? 'nativeLoadError' : 'loading'), busy: !failed, retry: failed ? retry : undefined, t })));
  });

  return { TileCard, ScopedPane };
}
