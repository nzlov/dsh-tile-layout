const lineageRow = (rows, id) => rows && Object.hasOwn(rows, id) ? rows[id] : undefined;

export function tileLineage(byId, rootSessionId, displayedId) {
  const chain = [];
  const seen = new Set();
  let id = displayedId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const row = lineageRow(byId, id);
    if (!row) break;
    const child = row.origin === 'subagent';
    chain.push({ id, title: row.displayTitle, child, parentId: child ? row.parentId : undefined });
    if (!child || id === rootSessionId) break;
    id = row.parentId;
  }
  chain.reverse();
  if (displayedId === rootSessionId) {
    return { chain: [{ id: rootSessionId, title: lineageRow(byId, rootSessionId)?.displayTitle }], incomplete: false };
  }

  const incomplete = chain[0]?.id !== rootSessionId;
  if (incomplete) {
    // Keep the saved root reachable while the child metadata arrives.
    const root = { id: rootSessionId, title: lineageRow(byId, rootSessionId)?.displayTitle };
    if (chain[0]?.child) {
      const first = chain[0];
      if (!first.parentId || chain.some(item => item.id === first.parentId)) {
        first.parentId = rootSessionId;
      }
      chain.unshift(root);
    } else {
      return {
        chain: [root, { id: displayedId, title: lineageRow(byId, displayedId)?.displayTitle || displayedId,
          child: true, parentId: rootSessionId }],
        incomplete,
      };
    }
  }
  return { chain, incomplete };
}

export function tileLineageWorkspace(chain, workspaceOf) {
  // The Workspace registry accounts for sessions by ID. Subagents without
  // their own membership inherit the nearest accounted ancestor.
  for (let index = chain.length - 1; index >= 0; index--) {
    const title = workspaceOf.get(chain[index].id)?.title?.trim();
    if (title) return title;
  }
}

function readTileCatalogLoad(snapshot, id) {
  const projection = lineageRow(snapshot.projectionsBySession, id);
  const entries = projection?.values?.subagentCatalog;
  const state = lineageRow(snapshot.byId, id)?.formatStatus === 'migration-required' ? 'migration-required'
    : !projection || projection.state === 'idle' ? (entries ? 'ready' : 'idle')
    : projection.state;
  return { state, entries, error: projection?.error };
}

export function readTileCatalog(snapshot, id) {
  const { state, entries, error } = readTileCatalogLoad(snapshot, id);
  return {
    state: state === 'migration-required' && entries !== undefined ? 'ready' : state,
    entries: entries ?? [],
    error,
  };
}

export function tileCatalogTree(snapshot, statuses, rootId, expanded, ancestors = new Set()) {
  const catalog = readTileCatalog(snapshot, rootId);
  const path = new Set(ancestors).add(rootId);
  const siblings = new Set();
  const nodes = [];
  for (const entry of catalog.entries) {
    if (path.has(entry.id) || siblings.has(entry.id)) continue;
    siblings.add(entry.id);
    const summary = lineageRow(snapshot.byId, entry.id);
    const external = entry.mode === 'external';
    const childCatalog = external ? null : readTileCatalog(snapshot, entry.id);
    const expandable = childCatalog !== null
      && childCatalog.entries.some(child => child.id !== entry.id && !path.has(child.id));
    const branch = expandable && expanded.has(entry.id)
      ? tileCatalogTree(snapshot, statuses, entry.id, expanded, path) : null;
    const running = !external && (statuses?.get(entry.id)?.running ?? summary?.running) === true;
    const status = running ? 'ongoing'
      : !external && summary?.projectionValues?.subagentTiming?.lastTurnCompleted === true ? 'done' : 'idle';
    const name = entry.name || entry.id;
    nodes.push({
      id: entry.id, parentId: rootId, mode: entry.mode, external, status, summary, expandable, branch,
      title: entry.label || summary?.displayTitle || name,
      detail: name,
      childState: childCatalog?.state,
      childError: childCatalog?.error,
    });
  }
  return { ...catalog, nodes };
}

export async function prepareTileCatalog(sessions, id, refresh = key => sessions.refreshProjections(key)) {
  if (await refresh(id) === false) return;
  const catalog = readTileCatalogLoad(sessions.list.getSnapshot(), id);
  if (catalog.state !== 'ready') return;
  const refreshed = new Set([id]);
  for (const entry of catalog.entries ?? []) {
    if (entry.mode === 'external' || refreshed.has(entry.id)) continue;
    refreshed.add(entry.id);
    const { state } = readTileCatalogLoad(sessions.list.getSnapshot(), entry.id);
    if (state !== 'migration-required' && state !== 'error') await refresh(entry.id);
  }
}

export function tileTokenTotal(usage) {
  if (!usage) return undefined;
  return usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

export function formatTileTokens(value) {
  const compact = scaled => scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
  if (value < 1000) return String(value);
  if (value < 1000000) return `${compact(value / 1000)}K`;
  return `${compact(value / 1000000)}M`;
}

export function tileActivityDuration(timing, status, now) {
  if (!timing) return undefined;
  const { active, settledMs } = timing;
  if (!active) return settledMs;
  return settledMs + Math.max(0, (status === 'ongoing' ? now : active.through) - active.since);
}

export function formatTileDuration(ms, t, exact = false) {
  const wholeSeconds = Math.floor(Math.max(0, ms) / 1000);
  const wholeMinutes = Math.floor(wholeSeconds / 60);
  const wholeHours = Math.floor(wholeMinutes / 60);
  const days = Math.floor(wholeHours / 24);
  const hours = wholeHours % 24;
  const pad = number => String(number).padStart(2, '0');
  const minutes = pad(wholeMinutes % 60);
  const seconds = pad(wholeSeconds % 60);
  if (exact && days) return t('subagentDurationExact', { days, hours: pad(hours), minutes, seconds });
  if (days >= 365) {
    const years = Math.floor(days / 365), months = Math.floor((days % 365) / 30);
    return t(months ? 'subagentDurationYearsMonths' : 'subagentDurationYears', { years, months });
  }
  if (days >= 30) {
    const months = Math.floor(days / 30), remainder = days % 30;
    return t(remainder ? 'subagentDurationMonthsDays' : 'subagentDurationMonths', { months, days: remainder });
  }
  if (days) return t(hours ? 'subagentDurationDaysHours' : 'subagentDurationDays', { days, hours });
  if (wholeHours) return t('subagentDurationHours', { hours: wholeHours, minutes, seconds });
  if (wholeMinutes) return t('subagentDurationMinutes', { minutes: wholeMinutes, seconds });
  return t('subagentDurationSeconds', { seconds: wholeSeconds });
}

export function tileLineageMenuPosition(anchor, menu, viewport) {
  const margin = 16, gap = 5;
  const below = viewport.height - margin - anchor.bottom - gap;
  const above = anchor.top - margin - gap;
  const top = below >= menu.height || below >= above ? anchor.bottom + gap : anchor.top - gap - menu.height;
  const clamp = (start, end) => Math.max(margin, Math.min(start, end));
  return {
    left: clamp(anchor.left, viewport.width - margin - menu.width),
    top: clamp(top, viewport.height - margin - menu.height),
  };
}
