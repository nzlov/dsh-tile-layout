import { createTileSelection, rememberTilePanel } from './selection.js';

const panelSlot = 'tileLayout.panel';
const tilesPath = 'M3 4.5h7.5v15H3z M13.5 4.5H21v15h-7.5z';
const selectedPath = tilesPath + ' M15.5 12l1.2 1.3 2.3-2.6';
const headerCss = '.dsh-st-toggle{display:inline-flex;flex:0 0 auto;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}.dsh-st-toggle:hover,.dsh-st-toggle[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-brand-text)}.dsh-st-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}';

export function createTileEntry(React, panel, dictionaries, loadPanel) {
  const { createElement: h, useEffect, useState, useSyncExternalStore } = React;

  function TilesIcon({ size = 16, selected = false }) {
    return h('svg', {
      viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true, focusable: false,
    }, h('path', { d: selected ? selectedPath : tilesPath }));
  }

  return {
    inject: ['slots', 'layout', 'locale', 'sessions', 'uiWorkspace', 'workspaces'],
    apply(ctx) {
      const selection = createTileSelection(window);
      ctx.effect(() => selection.dispose, panel + ': session selection');
      ctx.effect(() => ctx.locale.register(panel, dictionaries), panel + ': entry locales');
      const label = ctx.locale.bind(panel);
      let panelDisposal;

      function LazyPanel({ renderSlot, t }) {
        const [status, setStatus] = useState('loading');
        const [attempt, setAttempt] = useState(0);
        useEffect(() => {
          let active = true;
          let scope;
          function dispose() {
            if (!scope) return;
            panelDisposal = scope.dispose().catch(error => console.warn('[dsh-tile-layout] Panel cleanup failed', error));
            scope = undefined;
          }
          async function open() {
            try {
              const { createPanelPlugin } = await loadPanel();
              await panelDisposal;
              if (!active) return;
              scope = ctx.plugin(createPanelPlugin({ panel, panelSlot, selection }));
              await scope;
              if (active) setStatus('ready');
            } catch (error) {
              if (!active) return;
              dispose();
              console.warn('[dsh-tile-layout] Panel load failed', error);
              setStatus('error');
            }
          }
          void open();
          return () => { active = false; dispose(); };
        }, [attempt]);

        if (status === 'ready') return renderSlot(panelSlot);
        return h('div', { style: { height: '100%', display: 'grid', placeContent: 'center', justifyItems: 'center', gap: 12 } },
          h('span', { role: status === 'error' ? 'alert' : 'status' }, t(status === 'error' ? 'panelLoadError' : 'panelLoading')),
          status === 'error' && h('button', {
            type: 'button', onClick: () => { setStatus('loading'); setAttempt(previous => previous + 1); },
          }, t('retry')));
      }

      function ToggleButton({ sessionId, t }) {
        const selected = useSyncExternalStore(selection.subscribe, () => selection.selectedAnchor(sessionId) !== undefined);
        return h(React.Fragment, null, h('style', null, headerCss),
          h('button', {
            type: 'button', className: 'dsh-st-toggle', title: t(selected ? 'remove' : 'add'),
            'aria-label': t('toggle'), 'aria-pressed': selected,
            onClick: () => selection.update(sessionId, { toggle: true }),
          }, h(TilesIcon, { selected })));
      }
      function Toggle({ sessionId, useSessions, t }) {
        const isSubagent = useSessions(state => state.byId[sessionId]?.origin === 'subagent');
        return isSubagent ? null : h(ToggleButton, { sessionId, t });
      }

      ctx.slots.inject('main', function* () {
        yield ctx.slots.register({
          name: 'main', key: panel, locale: panel, children: { [panelSlot]: { kind: 'single', scope: 'root' } },
        }, LazyPanel);
        // Restore after registration. Reverse disposal preserves the flag across HMR.
        yield rememberTilePanel(ctx.layout, () => window.sessionStorage, panel);
      });
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: panel, order: 5, label: () => label('title'),
      }, TilesIcon));
      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities', id: panel, order: 2, locale: panel,
      }, Toggle));
    },
  };
}
