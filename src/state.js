import { bindingIdValid, tileSessionId } from './storage.js';

export { parseOrder, parseSessionBindings, SESSION_BINDINGS_KEY, STORAGE_KEY, tileSessionId } from './storage.js';
export { chooseSessionTile, createOrderStore, createSessionBindingStore, findSessionTile, moveBy, moveTo, PANEL_VIEW_KEY, rememberTilePanel } from './selection.js';

export function swipeDirection(dx, dy) {
  return Math.abs(dx) >= 64 && Math.abs(dx) > Math.abs(dy) * 1.5 ? (dx < 0 ? 1 : -1) : 0;
}

export function isFileTransfer(types) {
  return Array.from(types ?? []).some(type => type === 'Files' || type === 'application/x-dsh-file');
}

export function canRememberRootSession(id, hint, byId) {
  if (!bindingIdValid(id) || hint === false) return false;
  const row = Object.hasOwn(byId, id) ? byId[id] : undefined;
  if (row?.origin === 'subagent') return false;
  return hint === true || row !== undefined;
}

export function reconcileTileRoot(anchor, id, hint, byId, pending, bindings) {
  if (canRememberRootSession(id, hint, byId)) {
    pending.delete(anchor);
    bindings.bind(anchor, id);
  } else if (hint !== false && !Object.hasOwn(byId, id)) pending.set(anchor, id);
  else pending.delete(anchor);
}

export function reusableTileBlank(workspace, workspaceState, sessionState, occupied, agentPreset, bindingOf = () => undefined) {
  if (workspaceState?.phase !== 'ready' || sessionState?.phase !== 'ready') return undefined;
  const archived = new Set(workspaceState.archivedSessionIds);
  const members = new Set(workspaceState.items.flatMap(item => item.sessionIds));
  return sessionState.ids.find(id => {
    const row = Object.hasOwn(sessionState.byId, id) ? sessionState.byId[id] : undefined;
    if (!row || row.blank !== true || row.running || occupied.has(id)
      || sessionAvailability(row, archived.has(id), true) !== null) return false;
    if (Object.values(row.retainedBy ?? {}).some(count => count > 0)) return false;
    const live = bindingOf(id)?.session.getSnapshot();
    if (live && (!live.blank || live.running || live.promptAttempted || live.awaitingFirstTurn || live.pendingSubmissions?.length)) return false;
    const listed = row.projectionValues?.agentPreset;
    if (agentPreset !== undefined && typeof listed === 'string' && listed !== agentPreset) return false;
    // Registered defaults use exactly the native membership/directory test.
    // Legacy ungrouped blanks are only hints: the Host validates defaultCwd.
    return workspace ? row.cwd === workspace.path && workspace.sessionIds.includes(id) : !members.has(id);
  });
}

export async function createDefaultTileSession(ctx, getOccupied = () => new Set(), options = {}) {
  const workspace = await ctx.workspaces.initializeDefault();
  const request = { ...(workspace && { workspaceId: workspace.workspaceId }),
    ...(options.agentPreset !== undefined && { agentPreset: options.agentPreset }) };
  const candidate = reusableTileBlank(workspace, ctx.workspaces.list?.getSnapshot(), ctx.sessions.list?.getSnapshot(),
    getOccupied(), options.agentPreset, id => ctx.sessions.binding?.(id));
  let id;
  try { id = await ctx.sessions.create({ ...request, ...(candidate !== undefined && { sessionId: candidate }) }); }
  catch (error) {
    const failure = error?.rpcError;
    if (candidate === undefined || failure?.code !== 'session/conflict'
      || typeof failure.details?.requestedCwd !== 'string') throw error;
    // Legacy metadata cannot tell us the Host's current default directory.
    // Drop only the reuse hint; never replace that default with candidate.cwd.
    id = await ctx.sessions.create(request);
  }
  if (candidate !== undefined && id !== candidate) {
    // A cached blank may have begun work. Reconcile it just as native creation
    // does; only use the authoritative ID the Host actually returned.
    void ctx.sessions.refreshProjections?.(candidate).catch(error => console.warn('[dsh-tile-layout] Declined blank refresh failed', error));
  }
  if (getOccupied().has(id)) {
    // A different card claimed it while the request was in flight. Mint rather
    // than attach a second tile to that card, even without Web Locks support.
    id = await ctx.sessions.create(request);
    if (getOccupied().has(id)) throw new Error('New session was already claimed by another tile');
  }
  return id;
}

export function paneColumns(width, count) {
  return Math.max(1, Math.min(4, count, Math.floor((width + 12) / 352)));
}

export function sessionAvailability(row, archived, ready) {
  if (!ready && !row) return 'loading';
  if (archived) return 'archived';
  if (!row || row.origin === 'subagent') return 'unavailable';
  if (row.formatStatus === 'migration-required') return 'migration';
  return null;
}


// Match the native Workspace browser: an explicit tile may be blank, but an
// unselected blank is not a conversation to offer in the history picker.
export function sessionPickerChoices(order, targets, ids, byId, archived, ready) {
  const selected = new Set(order.map(anchor => tileSessionId(targets, anchor)));
  const available = ids.filter(id => {
    const row = Object.hasOwn(byId, id) ? byId[id] : undefined;
    return !selected.has(id) && sessionAvailability(row, archived.has(id), ready) === null && row.blank !== true;
  });
  return [...order.map(anchor => ({ anchor, sessionId: tileSessionId(targets, anchor) })),
    ...available.map(sessionId => ({ sessionId }))];
}

export function filterSessionPickerChoices(choices, { byId, workspaceOf, statuses, query, project, runStatus, untitled }) {
  const search = query.trim().toLocaleLowerCase();
  const matches = [];
  for (const choice of choices) {
    const { sessionId } = choice;
    const row = Object.hasOwn(byId, sessionId) ? byId[sessionId] : undefined;
    const workspace = workspaceOf.get(sessionId);
    if (project && project !== (workspace ? `workspace:${workspace.workspaceId}` : 'unassigned')) continue;

    const live = statuses?.get(sessionId);
    const running = live?.running ?? row?.running;
    const status = live?.pendingInteraction ? 'waiting' : running === true ? 'running' : running === false ? 'idle' : 'unknown';
    if (runStatus && runStatus !== status) continue;

    const title = row?.displayTitle || untitled;
    const detail = workspace?.title || row?.cwd || '';
    if (search && ![title + ' ' + detail, row?.cwd, workspace?.path]
      .some(value => value?.toLocaleLowerCase().includes(search))) continue;
    matches.push({ ...choice, title, detail, status });
  }
  return matches;
}
