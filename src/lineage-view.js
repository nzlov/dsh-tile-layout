import { formatTileDuration, formatTileTokens, prepareTileCatalog, tileActivityDuration, tileCatalogTree, tileLineage, tileLineageMenuPosition, tileLineageWorkspace, tileTokenTotal } from './lineage.js';

const switcherPath = 'M5.99951 12.7L8.95546 14.9478C9.40011 15.2859 9.62244 15.455 9.87526 15.488C9.95774 15.4988 10.0413 15.4988 10.1238 15.488C10.3766 15.455 10.5989 15.2859 11.0436 14.9478L13.9995 12.7 M13.9995 7.7417L11.0436 5.49387C10.5989 5.15574 10.3766 4.98668 10.1238 4.95362C10.0413 4.94283 9.95775 4.94283 9.87527 4.95362C9.62245 4.98668 9.40012 5.15574 8.95547 5.49387L5.99952 7.7417';
const lineageStatusLabels = { ongoing: 'subagentRunning', done: 'subagentCompleted', idle: 'subagentInactive' };
const lineageItems = menu => Array.from(menu?.querySelectorAll('[role="treeitem"]:not([aria-disabled="true"])') ?? []);

export function createTileLineage(React, createPortal, { IconCheckOutlineRegular, IconChevronRightOutlineRegular,
  IconRefreshOutlineRegular, MenuSurface, StateDot }) {
  const { createElement: h, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } = React;

  function CatalogNotice({ state, error, empty, retry, t }) {
    if (state === 'error' || error) {
      return h('div', { className: 'dsh-st-lineage-error', role: 'status' },
        h('span', null, error?.message || t('subagentLoadError')),
        h('button', { type: 'button', className: 'dsh-st-lineage-retry', onClick: retry },
          h(IconRefreshOutlineRegular, { size: 14, 'aria-hidden': true }), t('retry')));
    }
    const label = state === 'migration-required' ? 'subagentMigration'
      : empty && state === 'ready' ? 'subagentEmpty'
      : empty ? 'subagentLoading' : null;
    return label && h('div', { className: 'dsh-st-lineage-notice', role: 'status' }, t(label));
  }

  function TileCatalogLevel({ tree, rootId, selectedId, expanded, setExpanded, select, prepare, errors, now, t, level }) {
    const reserveDisclosure = tree.nodes.some(node => node.expandable);
    function toggle(node) {
      const next = new Set(expanded);
      if (node.branch) {
        function collapse(child) {
          next.delete(child.id);
          child.branch?.nodes.forEach(collapse);
        }
        collapse(node);
      } else {
        next.add(node.id);
        prepare(node.id);
      }
      setExpanded(next);
    }
    return h(React.Fragment, null,
      h(CatalogNotice, { state: tree.state, error: errors.get(rootId) ?? tree.error, empty: tree.nodes.length === 0,
        retry: () => prepare(rootId), t }),
      tree.nodes.map(node => {
        const current = node.id === selectedId;
        const usage = node.summary?.projectionValues;
        const total = tileTokenTotal(usage?.tokenUsage);
        const tokens = total === undefined ? '' : t('subagentTokens', { value: formatTileTokens(total) });
        const elapsed = tileActivityDuration(usage?.subagentTiming, node.status, now);
        const duration = elapsed === undefined ? '' : formatTileDuration(elapsed, t);
        const exact = elapsed === undefined ? '' : formatTileDuration(elapsed, t, true);
        const migration = node.childState === 'migration-required';
        const activity = t(node.external ? 'subagentExternal' : lineageStatusLabels[node.status]);
        const secondary = [node.detail, node.external ? activity : '', migration ? t('subagentMigration') : '']
          .filter(Boolean).join(' · ');
        const open = () => { if (!node.external) select(node.id, node.parentId); };
        return h('div', { key: node.id, className: 'dsh-st-lineage-node' },
          h('div', {
            role: 'treeitem', className: 'dsh-st-lineage-item', tabIndex: node.external ? -1 : 0,
            'aria-level': level, 'aria-current': current || undefined, 'aria-disabled': node.external || undefined,
            'aria-expanded': node.expandable ? Boolean(node.branch) : undefined,
            'aria-label': [node.title, secondary, !node.external ? activity : '', tokens, exact].filter(Boolean).join(' · '),
            'data-lineage-id': node.id, 'data-lineage-parent': node.parentId,
            onKeyDown: event => {
              if (event.target !== event.currentTarget) return;
              const key = event.key;
              if (key === 'Enter' || key === ' ') {
                event.preventDefault(); event.stopPropagation();
                open();
              } else if (node.expandable && (key === 'ArrowRight' && !node.branch || key === 'ArrowLeft' && node.branch)) {
                event.preventDefault(); event.stopPropagation();
                toggle(node);
              }
            },
          },
            h('div', { className: 'dsh-st-lineage-row', onClick: open },
              node.expandable ? h('button', {
                type: 'button', tabIndex: -1, className: 'dsh-st-lineage-disclosure',
                'aria-label': t(node.branch ? 'subagentCollapse' : 'subagentExpand', { label: node.title }),
                onClick: event => {
                  event.stopPropagation();
                  event.currentTarget.closest('[role="treeitem"]').focus({ preventScroll: true });
                  toggle(node);
                },
              }, h(IconChevronRightOutlineRegular, { size: 12, 'aria-hidden': true }))
                : reserveDisclosure && h('span', { className: 'dsh-st-lineage-disclosure-space' }),
              h('div', { className: 'dsh-st-lineage-clickarea' },
                h('span', { className: 'dsh-st-lineage-activity' }, h(StateDot, { state: node.status })),
                h('span', { className: 'dsh-st-lineage-content' },
                  h('span', { className: 'dsh-st-lineage-label' }, node.title),
                  h('span', { className: 'dsh-st-lineage-detail' }, secondary)),
                (tokens || duration) && h('span', { className: 'dsh-st-lineage-metrics' },
                  tokens && h('span', { className: 'dsh-st-lineage-tokens' }, tokens),
                  duration && h('span', { className: 'dsh-st-lineage-duration',
                    title: t('subagentExactDuration', { duration: exact }) }, duration)),
                h('span', { className: 'dsh-st-lineage-check', 'aria-hidden': true },
                  current && h(IconCheckOutlineRegular, { size: 16 })))),
            node.branch && h('div', { role: 'group', className: 'dsh-st-lineage-children' },
              h(TileCatalogLevel, { tree: node.branch, rootId: node.id, selectedId, expanded,
                setExpanded, select, prepare, errors, now, t, level: level + 1 }))),
          !node.branch && (node.childState === 'error' || errors.has(node.id))
            && h(CatalogNotice, { state: 'error', error: errors.get(node.id) ?? node.childError, retry: () => prepare(node.id), t }));
      }));
  }

  function TileCatalogMenu({ id, rootId, selectedId, trigger, focusIntent, close, select, cancelClose,
    scheduleClose, sessions, useSessions, useSessionStatus, t }) {
    const menuRef = useRef(null);
    const mounted = useRef(false);
    const [expanded, setExpanded] = useState(() => new Set());
    const [errors, setErrors] = useState(() => new Map());
    const projectionsBySession = useSessions(state => state.projectionsBySession);
    const byId = useSessions(state => state.byId);
    const statuses = useSessionStatus(state => state);
    const tree = useMemo(() => tileCatalogTree({ projectionsBySession, byId }, statuses, rootId, expanded),
      [projectionsBySession, byId, statuses, rootId, expanded]);
    const [now, setNow] = useState(Date.now);
    function hasRunning(branch) {
      return branch.nodes.some(node => node.status === 'ongoing' || node.branch && hasRunning(node.branch));
    }
    const running = hasRunning(tree);
    useEffect(() => {
      if (!running) return;
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), 1000);
      return () => clearInterval(timer);
    }, [running]);

    function prepare(parentId) {
      void prepareTileCatalog(sessions, parentId, async key => {
        if (!mounted.current) return false;
        setErrors(previous => {
          if (!previous.has(key)) return previous;
          const next = new Map(previous);
          next.delete(key);
          return next;
        });
        try { await sessions.refreshProjections(key); }
        catch (error) {
          if (mounted.current) setErrors(previous => new Map(previous).set(key, error));
          return false;
        }
        return mounted.current;
      });
    }
    useEffect(() => {
      mounted.current = true;
      prepare(rootId);
      return () => { mounted.current = false; };
    }, [rootId]);

    useLayoutEffect(() => {
      const menu = menuRef.current;
      const anchor = trigger.current;
      function position() {
        const { left, top } = tileLineageMenuPosition(anchor.getBoundingClientRect(), menu.getBoundingClientRect(),
          { width: window.innerWidth, height: window.innerHeight });
        Object.assign(menu.style, { left: `${left}px`, top: `${top}px` });
      }
      position();
      const observer = new ResizeObserver(position);
      observer.observe(anchor);
      observer.observe(menu);
      window.addEventListener('resize', position);
      window.addEventListener('scroll', position, true);
      return () => {
        observer.disconnect();
        window.removeEventListener('resize', position);
        window.removeEventListener('scroll', position, true);
      };
    }, [trigger]);
    useLayoutEffect(() => {
      const menu = menuRef.current;
      if (focusIntent.current === 'dialog') {
        menu.focus({ preventScroll: true });
        focusIntent.current = null;
      } else if (focusIntent.current === 'first') {
        const first = lineageItems(menu)[0];
        if (first) {
          first.focus();
          focusIntent.current = null;
        } else menu.focus({ preventScroll: true });
      }
    }, [focusIntent, tree]);
    useEffect(() => {
      function pointerDown(event) {
        if (!trigger.current?.contains(event.target) && !menuRef.current?.contains(event.target)) close();
      }
      function dismiss(event) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        close(menuRef.current?.contains(document.activeElement));
      }
      function enterFrame() { close(); }
      document.addEventListener('pointerdown', pointerDown, true);
      document.addEventListener('keydown', dismiss);
      const detach = Array.from(document.querySelectorAll('iframe[data-dsh-tile-layout]'), frame => {
        let inner;
        function listen() {
          inner?.removeEventListener('pointerdown', enterFrame, true);
          inner?.removeEventListener('keydown', dismiss);
          inner = frame.contentDocument;
          inner?.addEventListener('pointerdown', enterFrame, true);
          inner?.addEventListener('keydown', dismiss);
        }
        frame.addEventListener('load', listen);
        listen();
        return () => {
          frame.removeEventListener('load', listen);
          inner?.removeEventListener('pointerdown', enterFrame, true);
          inner?.removeEventListener('keydown', dismiss);
        };
      });
      return () => {
        document.removeEventListener('pointerdown', pointerDown, true);
        document.removeEventListener('keydown', dismiss);
        detach.forEach(remove => remove());
      };
    }, [trigger]);

    function handleKeys(event) {
      const menu = menuRef.current;
      const active = document.activeElement;
      if (event.target !== menu && event.target.getAttribute('role') !== 'treeitem') return;
      const items = lineageItems(menu);
      const index = items.indexOf(active);
      if (!items.length) return;
      let next;
      switch (event.key) {
        case 'Home': next = items[0]; break;
        case 'End': next = items.at(-1); break;
        case 'ArrowDown': next = items[(index + 1) % items.length]; break;
        case 'ArrowUp': next = items[index <= 0 ? items.length - 1 : index - 1]; break;
        case 'ArrowRight':
          next = items.find(item => item.dataset.lineageParent === active.dataset.lineageId);
          break;
        case 'ArrowLeft':
          next = items.find(item => item.dataset.lineageId === active.dataset.lineageParent);
          break;
        default: return;
      }
      if (next) { event.preventDefault(); next.focus(); }
    }

    return createPortal(h(MenuSurface, {
      ref: menuRef, id, role: 'dialog', tabIndex: -1, 'aria-label': t('subagentTree'),
      className: 'dsh-st-lineage-menu', onPointerEnter: cancelClose, onPointerLeave: scheduleClose, onKeyDown: handleKeys,
    }, h('div', { className: 'dsh-st-lineage-menu-body' },
      h('div', { role: 'tree', 'aria-label': t('subagentTree') },
        h(TileCatalogLevel, { tree, rootId, selectedId, expanded, setExpanded, select, prepare, errors, now, t, level: 1 })))),
    document.body);
  }

  function TileLineageSwitcher({ segment, current, displayedId, sessions, useSessions, useSessionStatus, navigate, t }) {
    const id = useId();
    const trigger = useRef(null);
    const focusIntent = useRef(null);
    const pinned = useRef(false);
    const timers = useRef({ open: undefined, close: undefined });
    const [open, setOpen] = useState(false);
    function cancelClose() { clearTimeout(timers.current.close); }
    function clearTimers() { clearTimeout(timers.current.open); cancelClose(); }
    function close(restoreFocus = false) {
      clearTimers();
      pinned.current = false;
      focusIntent.current = null;
      setOpen(false);
      if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    }
    useEffect(() => clearTimers, []);
    useEffect(() => { close(); }, [displayedId, segment.parentId]);

    function beginHover(event) {
      if (event.pointerType === 'touch') return;
      clearTimers();
      if (!open) timers.current.open = setTimeout(() => setOpen(true), 150);
    }
    function endHover(event) {
      if (event.pointerType === 'touch') return;
      clearTimers();
      if (!pinned.current) timers.current.close = setTimeout(close, 120);
    }
    function show(focus) {
      clearTimers();
      pinned.current = true;
      const menu = document.getElementById(id);
      if (menu) {
        const first = focus === 'first' && lineageItems(menu)[0];
        if (first) first.focus();
        else {
          focusIntent.current = focus === 'first' ? focus : null;
          menu.focus({ preventScroll: true });
        }
      } else {
        focusIntent.current = focus;
        setOpen(true);
      }
    }
    const title = segment.title || segment.id;
    return h(React.Fragment, null,
      h('button', {
        ref: trigger, type: 'button', className: 'dsh-st-lineage-switcher', title,
        'aria-haspopup': 'dialog', 'aria-expanded': open, 'aria-controls': open ? id : undefined,
        'aria-label': t(current ? 'subagentSwitch' : 'subagentAncestor', { title }),
        onPointerEnter: beginHover, onPointerLeave: endHover,
        onClick: () => {
          if (current) show('dialog');
          else { close(); navigate(segment.id, segment.parentId); }
        },
        onKeyDown: event => {
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          show('first');
        },
      }, h('span', { className: 'dsh-st-lineage-title' }, title),
      h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
        h('path', { d: switcherPath, stroke: 'currentColor', strokeWidth: 1.5 }))),
      open && h(TileCatalogMenu, {
        id, rootId: segment.parentId, selectedId: displayedId, trigger, focusIntent, close, cancelClose, scheduleClose: endHover,
        select: (target, parent) => { close(true); navigate(target, parent); },
        sessions, useSessions, useSessionStatus, t,
      }));
  }

  return function TileLineage({ sessionId, displayedId, byId, workspaceOf, title, t, sessions, useSessions, useSessionStatus, navigate }) {
    const { chain, incomplete } = useMemo(() => tileLineage(byId, sessionId, displayedId), [byId, sessionId, displayedId]);
    useEffect(() => {
      if (incomplete) void sessions.refreshProjections(sessionId).catch(error =>
        console.warn('[dsh-tile-layout] Could not refresh the tile session lineage', error));
    }, [incomplete, sessionId, sessions]);
    const workspace = tileLineageWorkspace(chain, workspaceOf);
    const single = chain.length === 1;
    if (single && !workspace) return h('h2', { title }, title);
    const separator = () => h('span', { className: 'dsh-st-lineage-separator', 'aria-hidden': true }, '/');
    function renderCrumb(segment, current = false) {
      return h('span', { key: segment.id, className: 'dsh-st-lineage-segment', 'aria-current': current || undefined },
        segment.child && separator(),
        segment.child && segment.parentId
          ? h(TileLineageSwitcher, { segment, current, displayedId, sessions, useSessions, useSessionStatus, navigate, t })
          : h('button', {
            type: 'button', className: 'dsh-st-lineage-root', title: segment.title || t('untitled'),
            onClick: () => navigate(segment.id),
          }, h('span', { className: 'dsh-st-lineage-title' }, segment.title || t('untitled'))));
    }
    return h('nav', { className: 'dsh-st-lineage', 'aria-label': t('sessionHierarchy') },
      workspace && h('span', { className: 'dsh-st-lineage-workspace' },
        h('span', { className: 'dsh-st-lineage-title', title: workspace }, workspace), separator()),
      !single && renderCrumb(chain[0]),
      chain.length > 2 && h('span', { className: 'dsh-st-lineage-middle' }, chain.slice(1, -1).map(segment => renderCrumb(segment))),
      single ? h('h2', { className: 'dsh-st-lineage-heading', title, 'aria-current': true }, title)
        : renderCrumb(chain.at(-1), true));
  };
}
