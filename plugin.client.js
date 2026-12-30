// dsh-plugin-message-tree — client half.
//
// Mimics ChatGPT's edit-message behavior: hover a past prompt to edit it,
// sending branches the conversation from that point (the host half performs
// the true rewind); ‹ 2/3 › switches between versions of the same message;
// a Versions view draws the whole tree.

// Route, CSS prefix and storage keys keep the `message-tree` spelling even
// though the package is dsh-plugin-message-edit: Moeblack's dsh-message-edit
// owns the `message-edit` names, and colliding would break both plugins when
// installed together. See lib/index.js for the full note.
const ROUTE = '/message-tree';
const VIEW_ORDER = 16;

function realGlobal() {
  try { if (typeof window !== 'undefined' && window) return window; } catch (e) {}
  try { if (typeof globalThis !== 'undefined' && globalThis) return globalThis; } catch (e) {}
  return null;
}

/* ------------------------------------------------------------- edit style -- */

// Which provider's message-edit LAYOUT to follow. All three put the controls
// below the bubble; what differs is which controls exist (only Claude offers
// retry), whether they wait for hover (ChatGPT and Claude) or stay visible
// (DeepSeek, like DSH itself), and whether the editor's Cancel/confirm sit
// inside the box or below it. Colours stay native in every preset. The choice
// is one attribute on <html>, so the stylesheet keys off it and switching
// takes effect live.
const STYLE_KEY = 'dsh-plugin-message-tree:style';
const STYLES = ['chatgpt', 'deepseek', 'claude'];
const DEFAULT_STYLE = 'chatgpt';

const styleStore = {
  value: null,
  listeners: [],
  get() {
    if (this.value === null) {
      const g = realGlobal();
      let stored = null;
      try { stored = g && g.localStorage && g.localStorage.getItem(STYLE_KEY); } catch (e) {}
      this.value = STYLES.indexOf(stored) !== -1 ? stored : DEFAULT_STYLE;
    }
    return this.value;
  },
  set(next) {
    this.value = STYLES.indexOf(next) !== -1 ? next : DEFAULT_STYLE;
    const g = realGlobal();
    try { if (g && g.localStorage) g.localStorage.setItem(STYLE_KEY, this.value); } catch (e) {}
    syncStyleAttribute();
    for (let i = 0; i < this.listeners.length; i++) {
      try { this.listeners[i](); } catch (e) {}
    }
  },
  subscribe(fn) {
    const listeners = this.listeners;
    listeners.push(fn);
    return function () {
      const at = listeners.indexOf(fn);
      if (at !== -1) listeners.splice(at, 1);
    };
  },
};

function syncStyleAttribute() {
  const g = realGlobal();
  const root = g && g.document && g.document.documentElement;
  if (root) root.setAttribute('data-mtx-style', styleStore.get());
}

/* ----------------------------------------------------------- active path -- */

// A version IS a whole session, so "which version am I looking at" is just
// "which session is open". Reopening a conversation lands on whichever session
// the sidebar points at — normally the family root — so a branch you had
// selected is silently dropped and the ring snaps back to 1/N.
//
// Remember the last session viewed for each family, keyed by the family's root,
// and restore it when you land back on that root. Recording happens for every
// family member you view, so walking the ring back to the root records the root
// and the restore then correctly does nothing (no ping-pong).
const PATH_KEY = 'dsh-plugin-message-tree:active-path';
const PATH_LIMIT = 200;

const activePathStore = {
  map: null,
  read() {
    if (this.map === null) {
      let parsed = null;
      try {
        const g = realGlobal();
        const raw = g && g.localStorage && g.localStorage.getItem(PATH_KEY);
        parsed = raw ? JSON.parse(raw) : null;
      } catch (e) {}
      this.map = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    }
    return this.map;
  },
  get(rootId) {
    if (!rootId) return undefined;
    const v = this.read()[rootId];
    return typeof v === 'string' ? v : undefined;
  },
  set(rootId, sessionId) {
    if (!rootId || !sessionId) return;
    const map = this.read();
    if (map[rootId] === sessionId) return;
    map[rootId] = sessionId;
    // Bound the map so a long-lived profile cannot grow it without limit.
    // Object key order is insertion order for string keys, so the oldest
    // entries are at the front.
    const keys = Object.keys(map);
    if (keys.length > PATH_LIMIT) {
      for (let i = 0; i < keys.length - PATH_LIMIT; i++) delete map[keys[i]];
    }
    try {
      const g = realGlobal();
      if (g && g.localStorage) g.localStorage.setItem(PATH_KEY, JSON.stringify(map));
    } catch (e) {}
  },
};

/** The family root for `sessionId`: walk parents until one has none. */
function rootOf(versions, sessionId) {
  if (!versions || sessionId === undefined) return undefined;
  const byId = new Map(versions.map(function (v) { return [v.sessionId, v]; }));
  let cursor = byId.get(sessionId);
  if (!cursor) return undefined;
  const seen = new Set();
  while (cursor.parentSessionId && !seen.has(cursor.sessionId)) {
    seen.add(cursor.sessionId);
    const parent = byId.get(cursor.parentSessionId);
    if (!parent) break;
    cursor = parent;
  }
  return cursor.sessionId;
}

// Families already restored in this page load. Without this the restore would
// re-fire on every re-render and fight a deliberate walk back to the root.
const restoredFamilies = new Set();
// Restores that have been triggered but whose navigation has not landed yet.
// While a root is in here we must not record it as the selection.
const pendingRestore = new Set();

// Subagent and Sidechat (`origin: 'side'`, DSH 0.2.3-alpha.3) sessions belong
// to the conversation that started them. DSH hides them from the sidebar; they
// are never versions, so they never join a family row or its activity.
function ownedRow(row) {
  return !!row && typeof row.origin === 'string';
}

// Sidebar-only projection: the real catalog remains available to VersionsView.
function sidebarRoot(id, byId) {
  const seen = new Set([id]);
  let current = id;
  while (byId[current] && !ownedRow(byId[current])) {
    const parent = byId[current].parentId;
    if (!parent || !byId[parent] || ownedRow(byId[parent]) || seen.has(parent)) break;
    seen.add(parent);
    current = parent;
  }
  return current;
}

function sidebarList(list) {
  // Native subagent activity can use byId-only entries absent from list.ids.
  // DSH selects the row of a subagent or side conversation in view by walking
  // its parentId to the first listed ordinary session. A hidden version is not
  // listed, so the walk is pointed at the row that stands for that version.
  const byId = {};
  for (const [id, row] of Object.entries(list.byId)) {
    if (!ownedRow(row)) continue;
    const parent = list.byId[row.parentId];
    const parentId = parent && !ownedRow(parent) ? sidebarRoot(row.parentId, list.byId) : row.parentId;
    byId[id] = parentId === row.parentId ? row : { ...row, parentId };
  }
  const ids = [];
  const seen = new Set();
  const catalogs = new Map();
  for (const id of list.ids) {
    const session = list.byId[id];
    if (!session) continue;
    const root = sidebarRoot(id, list.byId);
    if (!seen.has(root)) {
      // An owned row is its own root; keep its redirected parentId.
      const base = byId[root] ?? list.byId[root];
      byId[root] = { ...base, retainedBy: { ...base.retainedBy } };
      ids.push(root);
      seen.add(root);
    }
    const row = byId[root];
    row.updatedAt = Math.max(row.updatedAt || 0, session.updatedAt || 0);
    row.running = row.running || session.running;
    if (id !== root) row.retainedBy.mainView = (row.retainedBy.mainView || 0) + (session.retainedBy?.mainView || 0);
    // Native runningChildCount reads the owning session's projection, not its
    // parentId links. Seeded versions can inherit the same catalog entries.
    for (const child of list.projectionsBySession?.[id]?.values.subagentCatalog || []) {
      if (!catalogs.has(root)) catalogs.set(root, new Map());
      catalogs.get(root).set(child.id, child);
    }
  }
  const projectionsBySession = list.projectionsBySession && { ...list.projectionsBySession };
  for (const [root, children] of catalogs) {
    const projection = projectionsBySession[root];
    projectionsBySession[root] = { ...projection, values: { ...projection?.values, subagentCatalog: [...children.values()] } };
  }
  return { ...list, ids, byId, ...(projectionsBySession ? { projectionsBySession } : {}) };
}

// Only project actionable flags from ordinary, openable family members. Use
// the same candidates for display and navigation; native read/approval state
// belongs to each real session and is never acknowledged by this projection.
function sidebarAttention(statuses, list, workspaces) {
  const attention = new Map();
  if (!statuses) return attention;
  const archived = new Set(workspaces.archivedSessionIds);
  // Prefer the original within each priority, then native catalog order.
  const ids = new Set([...list.ids.map(id => sidebarRoot(id, list.byId)), ...list.ids]);
  for (const id of ids) {
    const session = list.byId[id];
    const root = sidebarRoot(id, list.byId);
    if (!session || session.blank || ownedRow(session) || archived.has(id) || archived.has(root)) continue;
    const status = statuses.get(id);
    if (!status) continue;
    const pending = ['approval', 'plan-review', 'question'].includes(status.pendingInteraction?.kind);
    const completed = status.completionUnread === true && !(status.running ?? session.running);
    if (!pending && !completed) continue;
    if (!attention.has(root)) attention.set(root, {});
    const row = attention.get(root);
    if (pending && !row.pending) row.pending = { id, interaction: status.pendingInteraction };
    if (completed && !row.completed) row.completed = id;
  }
  return attention;
}

function sidebarStatuses(statuses, list, attention, workspaces) {
  if (!statuses) return statuses;
  const grouped = new Map(statuses);
  for (const [id, status] of statuses) {
    const root = sidebarRoot(id, list.byId);
    if (id === root) continue;
    const row = grouped.get(root);
    grouped.set(root, { ...row,
      running: row?.running || status.running,
    });
  }
  for (const root of new Set(list.ids.map(id => sidebarRoot(id, list.byId)))) {
    if (ownedRow(list.byId[root]) || workspaces.archivedSessionIds.includes(root)) continue;
    const flags = attention.get(root);
    grouped.set(root, { ...grouped.get(root),
      completionUnread: !!flags?.completed,
      completionFailed: statuses.get(flags?.completed)?.completionFailed === true,
      pendingInteraction: flags?.pending?.interaction,
    });
  }
  return grouped;
}

function sidebarWorkspaces(state, list) {
  // Menus still act on the original session. Keep its real workspace, pin and
  // archive membership, including Ungrouped, rather than projecting a child's
  // membership onto a row whose native actions would disagree with it.
  const originals = ids => ids.filter(id => sidebarRoot(id, list.byId) === id);
  return {
    ...state,
    items: state.items.map(item => ({ ...item, sessionIds: originals(item.sessionIds) })),
    pinnedSessionIds: originals(state.pinnedSessionIds),
    archivedSessionIds: originals(state.archivedSessionIds),
  };
}

// The content a search row displays. DSH 0.4 also reports title matches as hits,
// and shows the workspace for them instead of their excerpt.
function shownSnippet(item) {
  return item.field === 'title' ? undefined : item.snippet;
}

function sidebarSearch(result, list, workspaces, archivedFilter, query = '', targets) {
  if (!result?.items) return result;
  // The native title/id search sees the projected originals only. Preserve
  // those matches for hidden branches as well, even when full-text search is
  // disabled by the host. Native result limits and hasMore still apply.
  const q = query.trim().toLowerCase();
  const archived = new Set(workspaces.archivedSessionIds);
  const visible = id => {
    const row = list.byId[id];
    return row && !row.blank && !ownedRow(row)
      && (archivedFilter === 'show' || (archivedFilter === 'only' ? archived.has(id) : !archived.has(id)));
  };
  const titleOrIdMatches = id => q && ((list.byId[id]?.title || '').toLowerCase().includes(q) || id.toLowerCase().includes(q));
  const rootMatches = id => {
    const cwd = list.byId[id]?.cwd || '';
    const label = workspaces.items.find(item => item.sessionIds.includes(id))?.title
      ?? (cwd.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || cwd);
    return q && (titleOrIdMatches(id) || label.toLowerCase().includes(q));
  };
  const local = q ? list.ids.filter(id => {
    return visible(id) && sidebarRoot(id, list.byId) !== id && titleOrIdMatches(id);
  }).map(sessionId => ({ sessionId })) : [];
  const families = new Map();
  for (const item of [...result.items, ...local]) {
    const sessionId = sidebarRoot(item.sessionId, list.byId);
    // Host search takes no archive filter. Filter real versions before merging,
    // and keep the original's archive visibility for the grouped entry itself.
    if (!visible(item.sessionId) || !visible(sessionId)) continue;
    if (!families.has(sessionId)) families.set(sessionId, []);
    families.get(sessionId).push(item);
  }
  return { ...result, items: [...families].map(([sessionId, matches]) => {
    const ordinary = rootMatches(sessionId);
    const live = matches.filter(item => !archived.has(item.sessionId));
    // In Show archived, an archived hit must not block a matching live member
    // (including a native local root match that is absent from Host results).
    if (!live.length && ordinary && !archived.has(sessionId)) return { sessionId };
    const candidates = live.length ? live : matches;
    const item = candidates.find(shownSnippet) || candidates[0];
    // A shared title alone does not express a request to change versions.
    // Any displayed content snippet selects its source, including the root.
    // Without one, only a hidden-only match selects a particular version.
    if (shownSnippet(item) || (item.sessionId !== sessionId && !ordinary)) targets.set(sessionId, item.sessionId);
    return { ...item, sessionId };
  }) };
}

function installSidebarGrouping(slots) {
  if (typeof slots.entriesOfSlot !== 'function') return;
  return slots.inject('sidebar.workspaces', function () {
    const entry = slots.entriesOfSlot('sidebar.workspaces').find(row => row.component);
    if (!entry) return;
    const Original = entry.component;
    function GroupedSidebar(props) {
      const prefs = usePrefs();
      const list = props.useSessions(state => state);
      const searchRequest = React.useRef(null);
      const workspaces = props.useWorkspaces(state => state);
      const latestView = React.useRef(null);
      const groupedArchive = React.useRef([]);
      const archivedFilter = props.useStore ? props.useStore(state => state.archivedFilter ?? 'default') : 'default';
      const archiveKey = JSON.stringify([...workspaces.archivedSessionIds].sort());
      const statuses = props.useSessionStatus ? props.useSessionStatus(state => state) : null;
      const grouped = React.useMemo(() => sidebarList(list), [list]);
      const groupedWorkspaces = React.useMemo(() => {
        const state = sidebarWorkspaces(workspaces, list);
        // DSH 0.4 starts its search over when it is given another archive list,
        // so pass the same one until its contents change.
        const last = groupedArchive.current, next = state.archivedSessionIds;
        if (last.length === next.length && last.every((id, i) => id === next[i])) return { ...state, archivedSessionIds: last };
        groupedArchive.current = next;
        return state;
      }, [workspaces, list]);
      const attention = React.useMemo(() => sidebarAttention(statuses, list, workspaces), [statuses, list, workspaces]);
      const groupedStatuses = React.useMemo(() => sidebarStatuses(statuses, list, attention, workspaces), [statuses, list, attention, workspaces]);
      latestView.current = { list, workspaces, attention };
      const active = list.ids.find(id => (list.byId[id]?.retainedBy?.mainView || 0) > 0);
      React.useEffect(() => {
        // A subagent or side conversation in view is not a version to reopen.
        if (prefs.foldSidebar && active && !ownedRow(list.byId[active])) activePathStore.set(sidebarRoot(active, list.byId), active);
      }, [active, list, prefs.foldSidebar]);
      const useSessions = selector => props.useSessions(state => selector(state === list ? grouped : sidebarList(state)));
      const useWorkspaces = selector => props.useWorkspaces(() => selector(groupedWorkspaces));
      const useSessionStatus = selector => props.useSessionStatus(() => selector(groupedStatuses));
      const open = id => {
        // An older rendered handler must not use a cleared flag, removed
        // version or newly archived destination after a newer snapshot arrived.
        const { list, workspaces, attention } = latestView.current;
        const request = searchRequest.current;
        searchRequest.current = null;
        if (workspaces.archivedSessionIds.includes(id)) {
          props.notifyArchivedNotOpenable?.();
          return;
        }
        // The row decides which version opens; the bubble must not decide again.
        if (prefs.openVersion === 'recent') restoredFamilies.add(id);
        // Native search keeps its AbortSignal alive through openSearchResult's
        // synchronous open call, then aborts it when the query clears/changes.
        // Keep root IDs for its local-title/content merge, but navigate to the
        // version that supplied the displayed snippet. Never persist this map.
        if (request && !request.signal?.aborted) {
          const target = request.targets.get(id);
          if (workspaces.archivedSessionIds.includes(target)) {
            props.notifyArchivedNotOpenable?.();
            return;
          }
          if (target && list.byId[target]) {
            activePathStore.set(id, target);
            props.open(target);
            return;
          }
        }
        const flags = attention.get(id);
        const actionable = flags?.pending?.id || flags?.completed;
        if (actionable) {
          // Also pin a root destination so the bubble-level remembered-path
          // restore cannot undo navigation to the original's pending work.
          activePathStore.set(id, actionable);
          props.open(actionable);
          return;
        }
        const archived = new Set(workspaces.archivedSessionIds);
        let target;
        if (prefs.openVersion === 'last') {
          const remembered = activePathStore.get(id);
          if (remembered && list.byId[remembered] && !archived.has(remembered)) target = remembered;
        } else if (prefs.openVersion === 'recent') {
          target = recentVersion(familyMembers(id, list).filter(member => !archived.has(member)), list.byId);
        }
        props.open(target || id);
      };
      // Native search clears its results whenever this callback changes.
      // Catalog/status updates must not restart an otherwise unchanged query;
      // archive membership/filter changes must remove newly hidden snippets.
      const searchSessions = React.useCallback((input, signal) => {
        // DSH 0.4 asks with a request object and reads a stream of result
        // batches; earlier hosts ask with the query and await one page.
        const streamed = typeof input === 'object';
        const query = streamed ? input.query : input;
        const targets = new Map();
        const previous = searchRequest.current;
        // More results and refreshes of one query keep the listed rows, and so
        // the versions they open, until the new batch is complete.
        const continuing = streamed && input.continuation && previous?.query === query;
        const listed = continuing ? previous.targets : targets;
        const request = { signal, query, targets: listed, rows: continuing ? previous.rows : new Map() };
        searchRequest.current = request;
        const project = result => {
          targets.clear();
          return sidebarSearch(result, latestView.current.list, latestView.current.workspaces, archivedFilter, query, targets);
        };
        async function page() {
          try { return project(await props.searchSessions(query, signal)); }
          catch (error) {
            if (signal?.aborted) throw error;
            const local = project({ items: [], hasMore: false });
            if (!local.items.length) throw error;
            return local;
          }
        }
        async function* frames() {
          const seen = new Set(input.seen);
          const hits = [];
          const { list, workspaces } = latestView.current;
          const archived = new Set(workspaces.archivedSessionIds);
          const previousRows = new Map([...request.rows].filter(([id]) => seen.has(id)));
          const canReplace = new Set();
          const consumed = new Set();
          for (const id of seen) {
            const family = [id, ...familyMembers(id, list)];
            // A listed family is complete unless its active original is showing
            // an archived hit. Leave its active versions eligible for More.
            if (archivedFilter === 'show' && previousRows.has(id) && !archived.has(id) && archived.has(listed.get(id))) {
              canReplace.add(id);
              for (const member of family) if (archived.has(member)) consumed.add(member);
            } else {
              for (const member of family) consumed.add(member);
            }
          }
          let projected, replacements;
          const matches = () => {
            const { items } = project({ items: hits });
            replacements = items.filter(item => canReplace.has(item.sessionId)
              && !latestView.current.workspaces.archivedSessionIds.includes(targets.get(item.sessionId) ?? item.sessionId));
            const replacing = new Set(replacements.map(item => item.sessionId));
            for (const id of seen) if (!replacing.has(id)) targets.delete(id);
            return { type: 'matches', items: items.filter(item => !seen.has(item.sessionId)) };
          };
          let next = input.seen ? { ...input, seen: [...consumed] } : input;
          try {
            while (next && !signal?.aborted) {
              const current = next;
              next = null;
              for await (const frame of props.searchSessions(current, signal)) {
                if (signal?.aborted) return;
                if (frame.type === 'matches') {
                  hits.push(...frame.items);
                  projected = matches();
                  yield projected;
                  continue;
                }
                // Names and IDs of hidden versions match without any host hit.
                if (!projected) {
                  projected = matches();
                  yield projected;
                }
                // DSH hides More when this page adds no rows, even if it
                // updates an earlier row. Advance using the raw session IDs.
                if (!projected.items.length && frame.hasMore && frame.available) {
                  const previousSize = consumed.size;
                  for (const item of hits) consumed.add(item.sessionId);
                  if (consumed.size > previousSize) {
                    next = { ...input, expanded: true, continuation: true, seen: [...consumed] };
                    break;
                  }
                }
                const nextTargets = new Map([...listed].filter(([id]) => seen.has(id)));
                for (const item of replacements) {
                  const { sessionId, title, field, snippet, highlights } = item;
                  // DSH retains the earlier object and ignores later duplicate
                  // IDs. Update that object before the done frame renders it.
                  Object.assign(previousRows.get(sessionId), { title, field, snippet, highlights });
                  nextTargets.delete(sessionId);
                }
                request.targets = new Map([...nextTargets, ...targets]);
                request.rows = new Map([...previousRows, ...projected.items.map(item => [item.sessionId, item])]);
                yield frame;
                return;
              }
            }
          } catch (error) {
            if (!signal?.aborted && !hits.length) yield matches();
            throw error;
          }
        }
        return streamed ? frames() : page();
      }, [props.searchSessions, archivedFilter, archiveKey]);
      return React.createElement(Original, prefs.foldSidebar ? { ...props, useSessions, useWorkspaces,
        ...(props.useSessionStatus ? { useSessionStatus } : {}), open, searchSessions } : props);
    }
    // Reuse the native entry so its child slots, store and menus stay intact.
    entry.component = GroupedSidebar;
    return function () { if (entry.component === GroupedSidebar) entry.component = Original; };
  });
}

// The rename dialog every entry point opens: a row double-click, the row and
// header menus, and the rename shortcut all commit through its renameSession.
const RENAME_DIALOG_ID = 'workspace.session-rename';

/** The sessions one grouped sidebar row stands for: the original and its versions. */
function familyMembers(sessionId, list) {
  const byId = list.byId || {};
  if (!byId[sessionId] || ownedRow(byId[sessionId])) return [sessionId];
  const root = sidebarRoot(sessionId, byId);
  return (list.ids || []).filter(id => byId[id] && !ownedRow(byId[id]) && sidebarRoot(id, byId) === root);
}

/**
 * The member with the latest activity. DSH's updatedAt is already the later of
 * creation and the last prompt; blank and unlisted sessions never qualify.
 */
function recentVersion(ids, byId) {
  let best;
  for (const id of ids) {
    const row = byId[id];
    if (!row || row.blank || ownedRow(row)) continue;
    if (best === undefined || (row.updatedAt || 0) > (byId[best].updatedAt || 0)) best = id;
  }
  return best;
}

/**
 * With grouping on, one sidebar row is one conversation, so a rename names the
 * conversation: every member gets the title, whichever row, menu or shortcut
 * asked. Otherwise the row and a version's header disagree, and the next
 * version inherits a stale name. Grouping off keeps per-session renames.
 */
function installFamilyRename(slots, sessions) {
  if (typeof slots.entriesOfSlot !== 'function') return;
  return slots.inject('shell.overlay', function () {
    const entry = slots.entriesOfSlot('shell.overlay')
      .find(row => row.component && ((row.options && row.options.id) || row.id) === RENAME_DIALOG_ID);
    if (!entry) return;
    const Original = entry.component;
    function FamilyRenameDialog(props) {
      const prefs = usePrefs();
      const native = props.renameSession;
      const renameSession = React.useCallback(async (sessionId, title) => {
        // The named session first: on any failure it behaves as natively.
        await native(sessionId, title);
        let failure;
        for (const id of familyMembers(sessionId, sessions.list.getSnapshot())) {
          if (id === sessionId) continue;
          try { await native(id, title); } catch (error) { failure = failure || error; }
        }
        if (failure) throw failure;
      }, [native]);
      return React.createElement(Original, prefs.foldSidebar && typeof native === 'function' ? { ...props, renameSession } : props);
    }
    entry.component = FamilyRenameDialog;
    return function () { if (entry.component === FamilyRenameDialog) entry.component = Original; };
  });
}

/* --------------------------------------------------------------- prefs -- */

// Behaviour toggles, persisted next to the style choice. Both default to the
// behaviour the user asked for rather than the old one.
const PREFS_KEY = 'dsh-plugin-message-tree:prefs';
// Which version opening a conversation lands on.
const OPEN_VERSIONS = ['recent', 'last', 'root'];
const PREFS_DEFAULTS = {
  // Opt in to one sidebar entry per conversation family.
  foldSidebar: false,
  // The most recently active version, like DeepSeek's newest branch.
  openVersion: 'recent',
  // Cancel a still-running turn before an edit forks the conversation.
  stopOnEdit: true,
};

/** A stored choice, or the one the former on/off "remember" switch meant. */
function storedOpenVersion(parsed) {
  if (parsed && OPEN_VERSIONS.indexOf(parsed.openVersion) !== -1) return parsed.openVersion;
  if (parsed && typeof parsed.rememberPath === 'boolean') return parsed.rememberPath ? 'last' : 'root';
  return PREFS_DEFAULTS.openVersion;
}

const prefsStore = {
  value: null,
  listeners: [],
  get() {
    if (this.value === null) {
      let parsed = null;
      try {
        const g = realGlobal();
        const raw = g && g.localStorage && g.localStorage.getItem(PREFS_KEY);
        parsed = raw ? JSON.parse(raw) : null;
      } catch (e) {}
      const out = {};
      for (const k in PREFS_DEFAULTS) {
        out[k] = k === 'openVersion' ? storedOpenVersion(parsed)
          : parsed && typeof parsed[k] === 'boolean' ? parsed[k] : PREFS_DEFAULTS[k];
      }
      this.value = out;
    }
    return this.value;
  },
  set(patch) {
    const next = Object.assign({}, this.get(), patch);
    this.value = next;
    try {
      const g = realGlobal();
      if (g && g.localStorage) g.localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch (e) {}
    for (let i = 0; i < this.listeners.length; i++) {
      try { this.listeners[i](); } catch (e) {}
    }
  },
  subscribe(fn) {
    const listeners = this.listeners;
    listeners.push(fn);
    return function () {
      const at = listeners.indexOf(fn);
      if (at !== -1) listeners.splice(at, 1);
    };
  },
};

function usePrefs() {
  const [, force] = React.useReducer(function (x) { return x + 1; }, 0);
  React.useEffect(function () { return prefsStore.subscribe(force); }, []);
  return prefsStore.get();
}

function useStyle() {
  const [, force] = React.useReducer(function (x) { return x + 1; }, 0);
  React.useEffect(function () { return styleStore.subscribe(force); }, []);
  return styleStore.get();
}

/* ------------------------------------------------------- timeline store -- */

const MAX_CACHED_SESSIONS = 500;
const MAX_CACHED_ROOTS = 50;

// High-performance family-aware tree cache with zero-flicker Stale-While-Revalidate.
const treeStore = {
  bySession: new Map(),
  byRoot: new Map(),
  inflight: new Map(),
  listeners: [],

  get(sessionId) {
    if (!sessionId) return null;
    return this.bySession.get(sessionId) || null;
  },

  notify() {
    for (let i = 0; i < this.listeners.length; i++) {
      try { this.listeners[i](); } catch (e) {}
    }
  },

  subscribe(fn) {
    const listeners = this.listeners;
    listeners.push(fn);
    return function () {
      const at = listeners.indexOf(fn);
      if (at !== -1) listeners.splice(at, 1);
    };
  },

  _prune() {
    while (this.bySession.size > MAX_CACHED_SESSIONS) {
      const oldestKey = this.bySession.keys().next().value;
      this.bySession.delete(oldestKey);
    }
    while (this.byRoot.size > MAX_CACHED_ROOTS) {
      const oldestKey = this.byRoot.keys().next().value;
      this.byRoot.delete(oldestKey);
    }
  },

  setTree(sessionId, versions, timestamp) {
    if (!Array.isArray(versions)) versions = [];
    const rootId = rootOf(versions, sessionId) || sessionId;
    const updatedAt = typeof timestamp === 'number' ? timestamp : Date.now();
    const existingRoot = this.byRoot.get(rootId);
    if (existingRoot && (existingRoot.updatedAt || 0) > updatedAt) {
      return;
    }

    const entry = { versions: versions, rootId: rootId, loading: false, error: null, updatedAt: updatedAt };
    this.byRoot.set(rootId, entry);

    for (let i = 0; i < versions.length; i++) {
      const v = versions[i];
      if (v && v.sessionId && !v.deleted) {
        this.bySession.set(v.sessionId, entry);
      }
    }
    this.bySession.set(sessionId, entry);
    this._prune();
    this.notify();
  },

  async load(sessionId) {
    if (!sessionId) return;
    const g = realGlobal();
    if (!g || typeof g.fetch !== 'function') return;

    if (this.inflight.has(sessionId)) return this.inflight.get(sessionId);

    const existing = this.bySession.get(sessionId);
    const reqTime = Date.now();
    if (existing) {
      this.bySession.set(sessionId, Object.assign({}, existing, { loading: true }));
    } else {
      this.bySession.set(sessionId, { versions: null, loading: true, error: null, updatedAt: 0 });
    }

    const self = this;
    const promise = (async function () {
      try {
        const res = await g.fetch(ROUTE + '?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        self.setTree(sessionId, data.versions, reqTime);
      } catch (e) {
        const errStr = String((e && e.message) || e);
        const prev = self.bySession.get(sessionId);
        self.bySession.set(sessionId, {
          versions: prev ? prev.versions : null,
          loading: false,
          error: errStr,
          updatedAt: prev ? prev.updatedAt : 0,
        });
        self.notify();
      } finally {
        self.inflight.delete(sessionId);
      }
    })();

    this.inflight.set(sessionId, promise);
    return promise;
  },

  ensure(sessionId) {
    if (!sessionId) return;
    const entry = this.bySession.get(sessionId);
    if (!entry || !entry.versions) {
      this.load(sessionId);
    } else if (Date.now() - (entry.updatedAt || 0) > 8000 && !entry.loading) {
      this.load(sessionId);
    }
  },

  invalidate(sessionId) {
    if (sessionId) {
      const entry = this.bySession.get(sessionId);
      if (entry && entry.rootId) {
        const rootEntry = this.byRoot.get(entry.rootId);
        if (rootEntry) rootEntry.updatedAt = 0;
      }
      this.load(sessionId);
    } else {
      this.bySession.forEach(function (e) { if (e) e.updatedAt = 0; });
      this.byRoot.forEach(function (e) { if (e) e.updatedAt = 0; });
      this.notify();
    }
  },
};

function useTree(sessionId) {
  const [, force] = React.useReducer(function (x) { return x + 1; }, 0);
  React.useEffect(function () { return treeStore.subscribe(force); }, []);
  React.useEffect(function () { if (sessionId) treeStore.ensure(sessionId); }, [sessionId]);
  return sessionId ? treeStore.get(sessionId) : null;
}

/**
 * The ‹ › ring for the message at `turn` while viewing `sessionId`.
 *
 * Versions are whole sessions: an edit creates a child rewound to before the
 * turn. Walking up from the current session, sessions whose edit targets a
 * LATER turn still inherit this one, so they are skipped; landing on a
 * session that targets exactly this turn means we are viewing one of its
 * alternatives, whose original lives in that session's parent.
 */
function ringFor(versions, sessionId, turn) {
  if (!versions) return null;
  const byId = new Map(versions.map(function (v) { return [v.sessionId, v]; }));
  let cursor = byId.get(sessionId);
  if (!cursor) return null;
  while (cursor.parentSessionId && typeof cursor.targetTurn === 'number' && cursor.targetTurn > turn) {
    const parent = byId.get(cursor.parentSessionId);
    if (!parent) break;
    cursor = parent;
  }
  let fork = cursor;
  while (fork.parentSessionId && typeof fork.targetTurn === 'number' && fork.targetTurn === turn) {
    const parent = byId.get(fork.parentSessionId);
    if (!parent) break;
    fork = parent;
  }
  function walksToFork(start) {
    let x = start;
    const seen = new Set();
    while (x && !seen.has(x.sessionId)) {
      seen.add(x.sessionId);
      if (x.sessionId === fork.sessionId) return true;
      if (typeof x.targetTurn !== 'number' || x.targetTurn !== turn) return false;
      x = x.parentSessionId ? byId.get(x.parentSessionId) : null;
    }
    return false;
  }
  // A deleted (ghost) version still anchors the fork and still bridges the
  // parent walks above, but it cannot be opened, so it never appears among
  // the alternatives: the ring renumbers over the survivors.
  const alternatives = versions
    .filter(function (v) {
      return !v.deleted && (v.sessionId === fork.sessionId || (v.targetTurn === turn && walksToFork(v)));
    })
    .sort(function (a, b) {
      return a.createdAt - b.createdAt || String(a.sessionId).localeCompare(String(b.sessionId));
    });
  if (alternatives.length < 2) return null;
  let index = alternatives.findIndex(function (v) { return v.sessionId === cursor.sessionId; });
  if (index === -1) index = alternatives.findIndex(function (v) { return v.sessionId === sessionId; });
  if (index === -1) index = 0;
  return { alternatives: alternatives, index: index };
}

/* ------------------------------------------------------------ mutations -- */

/**
 * Open a version, unarchiving it first when needed. The app cannot navigate
 * to an archived session (it bounces to the workspace picker), so an archived
 * target is activated through the host route before opening. Ghosts (deleted
 * versions) are never openable.
 */
async function openVersionTarget(navigation, v) {
  if (!v || v.deleted || !navigation) return;
  if (v.archived) {
    try {
      await mutate({ action: 'activate', sessionId: v.sessionId });
      treeStore.invalidate();
    } catch (e) {}
  }
  openWhenListed(navigation, v.sessionId);
}

/**
 * Open a version the user picked in the ‹ › ring or the Versions tree. Landing
 * on the original that way is a choice, so the open-a-conversation restore
 * must not send them back to another version.
 */
function openChosenVersion(navigation, versions, v) {
  const root = rootOf(versions, v && v.sessionId);
  if (root) restoredFamilies.add(root);
  return openVersionTarget(navigation, v);
}

function openWhenListed(navigation, sessionId) {
  const list = navigation.list;
  const open = navigation.openVersion;
  if (!list || typeof list.getSnapshot !== 'function') { open(sessionId); return; }
  if (list.getSnapshot().byId[sessionId] !== undefined) { open(sessionId); return; }
  const stop = list.subscribe(function () {
    if (list.getSnapshot().byId[sessionId] !== undefined) {
      stop();
      open(sessionId);
    }
  });
}

async function mutate(operation) {
  const g = realGlobal();
  const res = await g.fetch(ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(operation),
  });
  const body = await res.json().catch(function () { return {}; });
  if (!res.ok) {
    const error = new Error(body.error || ('HTTP ' + res.status));
    // Refusals the editor can explain in the user's language.
    if (body.code === 'context-window') Object.assign(error, { code: body.code, tokens: body.tokens, window: body.window });
    if (body.code === 'attachment') Object.assign(error, { code: body.code, reason: body.reason, limit: body.limit });
    throw error;
  }
  return body;
}

/* ---------------------------------------------------------------- utils -- */

function contentText(content) {
  if (!Array.isArray(content)) return '';
  let out = '';
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (block && block.type === 'text' && typeof block.text === 'string') {
      out += (out ? '\n' : '') + block.text;
    }
  }
  return out;
}

function firstTextBlockIndex(content) {
  if (!Array.isArray(content)) return -1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] && content[i].type === 'text') return i;
  }
  return -1;
}

function imageCount(content) {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] && content[i].type === 'image') n += 1;
  }
  return n;
}

function attachmentParts(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (block && block.attachment) {
      if (block.type === 'image') out.push({ type: 'image', image: { attachment: block.attachment } });
      else if (block.type === 'file') out.push({ type: 'file', file: block.attachment });
    }
  }
  return out;
}

/** Content indices of the images and files a message carries: what the editor keeps or removes. */
function attachmentIndices(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (block && block.attachment && (block.type === 'image' || block.type === 'file')) out.push(i);
  }
  return out;
}

// The image types DSH's composer accepts; the host checks them again.
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
let addedImageSeq = 0;

function isImageFile(file) {
  return !!file && IMAGE_TYPES.indexOf(file.type) !== -1;
}

/** One added image in the form DSH's composer sends: canonical base64 of its bytes. */
function encodeImage(file) {
  return new Promise(function (resolve, reject) {
    const reader = new (realGlobal().FileReader)();
    reader.onload = function () {
      const url = String(reader.result);
      resolve({ type: 'image', mediaType: file.type, data: url.slice(url.indexOf(',') + 1),
        ...(file.name ? { name: file.name } : {}) });
    };
    reader.onerror = function () { reject(reader.error || new Error('The image could not be read.')); };
    reader.readAsDataURL(file);
  });
}

function previewUrl(file) {
  const g = realGlobal();
  try { return g && g.URL && typeof g.URL.createObjectURL === 'function' ? g.URL.createObjectURL(file) : null; } catch (e) { return null; }
}

function revokePreview(url) {
  const g = realGlobal();
  try { if (url && g && g.URL && typeof g.URL.revokeObjectURL === 'function') g.URL.revokeObjectURL(url); } catch (e) {}
}

function clip(text, max) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function timeLabel(ms) {
  try {
    const d = new Date(ms);
    const p = function (n) { return n < 10 ? '0' + n : String(n); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  } catch (e) {
    return '';
  }
}

/* ---------------------------------------------------------- graph layout -- */

const CARD_W = 176;
const SLOT_X = 206;
const SLOT_Y = 132;

/**
 * The prompt text a version sent at its fork: an edit's own text, even when the
 * edit left only images, else the retried original.
 */
function versionText(v) {
  return typeof v.after === 'string' ? v.after : (v.before || '');
}

/**
 * Project conversation family versions into a turn-level branching tree.
 */
function buildTurnTree(versions, currentSessionId) {
  if (!versions || versions.length === 0) return [];
  const byId = new Map(versions.map(function (v) { return [v.sessionId, v]; }));

  let rootVersion = versions.find(function (v) { return !v.parentSessionId; });
  if (!rootVersion) {
    const rootId = rootOf(versions, currentSessionId) || (versions[0] && versions[0].sessionId);
    rootVersion = (rootId && byId.get(rootId)) || versions[0];
  }
  const rootSessionId = rootVersion.sessionId;

  const activeSessionPath = new Set();
  let cursor = byId.get(currentSessionId);
  const seenSessions = new Set();
  while (cursor && !seenSessions.has(cursor.sessionId)) {
    seenSessions.add(cursor.sessionId);
    activeSessionPath.add(cursor.sessionId);
    cursor = cursor.parentSessionId ? byId.get(cursor.parentSessionId) : null;
  }

  const nodes = [];
  const rootNodeId = rootSessionId + '#root';
  const nodeMap = new Map();

  const rootNode = {
    id: rootNodeId,
    sessionId: rootSessionId,
    turn: 0,
    isRoot: true,
    time: rootVersion.createdAt || 0,
    current: currentSessionId === rootSessionId && (!rootVersion.turns || rootVersion.turns.length === 0),
    onCurrentPath: true,
    deleted: !!rootVersion.deleted,
    archived: !!rootVersion.archived,
  };
  nodes.push(rootNode);
  nodeMap.set(rootNodeId, rootNode);

  function findParentTurnNodeId(v, turn) {
    if (!v.parentSessionId) {
      if (turn === 1) return rootNodeId;
      return v.sessionId + '#t' + (turn - 1);
    }
    if (turn === v.targetTurn) {
      if (v.targetTurn === 1) return rootNodeId;
      return v.parentSessionId + '#t' + (v.targetTurn - 1);
    }
    return v.sessionId + '#t' + (turn - 1);
  }

  for (let i = 0; i < versions.length; i++) {
    const v = versions[i];
    const isCurrentSession = v.sessionId === currentSessionId;
    const turns = Array.isArray(v.turns) && v.turns.length > 0 ? v.turns : [];

    if (!v.parentSessionId) {
      for (let j = 0; j < turns.length; j++) {
        const t = turns[j];
        const turnNum = t.turn;
        const turnNodeId = v.sessionId + '#t' + turnNum;
        const parentId = findParentTurnNodeId(v, turnNum);
        const node = {
          id: turnNodeId,
          sessionId: v.sessionId,
          turn: turnNum,
          parentId: parentId,
          time: t.time || v.createdAt,
          text: t.text || '',
          images: t.images || 0,
          current: isCurrentSession,
          onCurrentPath: false,
          deleted: !!v.deleted,
          archived: !!v.archived,
        };
        nodes.push(node);
        nodeMap.set(turnNodeId, node);
      }
    } else {
      const targetTurn = typeof v.targetTurn === 'number' ? v.targetTurn : 1;
      const ownTurns = turns.filter(function (t) { return t.turn >= targetTurn; });

      if (ownTurns.length === 0) {
        const turnNodeId = v.sessionId + '#t' + targetTurn;
        const parentId = findParentTurnNodeId(v, targetTurn);
        const node = {
          id: turnNodeId,
          sessionId: v.sessionId,
          turn: targetTurn,
          parentId: parentId,
          operation: v.operation || 'edit',
          text: versionText(v),
          images: 0,
          time: v.createdAt || 0,
          current: isCurrentSession,
          onCurrentPath: false,
          deleted: !!v.deleted,
          archived: !!v.archived,
        };
        nodes.push(node);
        nodeMap.set(turnNodeId, node);
      } else {
        for (let j = 0; j < ownTurns.length; j++) {
          const t = ownTurns[j];
          const turnNum = t.turn;
          const turnNodeId = v.sessionId + '#t' + turnNum;
          const parentId = findParentTurnNodeId(v, turnNum);
          const isForkTurn = turnNum === targetTurn;
          const node = {
            id: turnNodeId,
            sessionId: v.sessionId,
            turn: turnNum,
            parentId: parentId,
            operation: isForkTurn ? v.operation : undefined,
            // A prompt of images alone has no text to fall back from.
            text: t.text || (isForkTurn && !t.images ? versionText(v) : ''),
            images: t.images || 0,
            time: t.time || v.createdAt,
            current: isCurrentSession,
            onCurrentPath: false,
            deleted: !!v.deleted,
            archived: !!v.archived,
          };
          nodes.push(node);
          nodeMap.set(turnNodeId, node);
        }
      }
    }
  }

  const allIds = new Set(nodes.map(function (n) { return n.id; }));
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].parentId && !allIds.has(nodes[i].parentId)) {
      nodes[i].parentId = rootNodeId;
    }
  }

  const activePathIds = new Set();
  let latestNode = null;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.sessionId === currentSessionId) {
      if (!latestNode || (n.turn || 0) >= (latestNode.turn || 0)) {
        latestNode = n;
      }
    }
  }
  let pathCursor = latestNode || nodes[0];
  const seenPath = new Set();
  while (pathCursor && !seenPath.has(pathCursor.id)) {
    seenPath.add(pathCursor.id);
    activePathIds.add(pathCursor.id);
    pathCursor = pathCursor.parentId ? nodeMap.get(pathCursor.parentId) : null;
  }
  activePathIds.add(rootNodeId);

  for (let i = 0; i < nodes.length; i++) {
    nodes[i].onCurrentPath = activePathIds.has(nodes[i].id);
  }

  return nodes;
}

/**
 * Tidy tree layout for turn nodes: leaves claim successive horizontal slots,
 * parents center over their children, siblings ordered by creation time.
 */
function layoutTurnTree(nodes) {
  const byId = new Map(nodes.map(function (n) { return [n.id, n]; }));
  const children = new Map();
  const roots = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.parentId && byId.has(n.parentId)) {
      if (!children.has(n.parentId)) children.set(n.parentId, []);
      children.get(n.parentId).push(n);
    } else {
      roots.push(n);
    }
  }
  children.forEach(function (list) {
    list.sort(function (a, b) { return (a.time || 0) - (b.time || 0) || String(a.id).localeCompare(String(b.id)); });
  });
  roots.sort(function (a, b) { return (a.time || 0) - (b.time || 0) || String(a.id).localeCompare(String(b.id)); });
  const pos = new Map();
  let cursor = 0;
  function walk(n, depth) {
    const kids = children.get(n.id) || [];
    if (kids.length === 0) {
      pos.set(n.id, { x: cursor * SLOT_X, y: depth * SLOT_Y });
      cursor += 1;
      return;
    }
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < kids.length; i++) {
      walk(kids[i], depth + 1);
      const p = pos.get(kids[i].id);
      if (p.x < lo) lo = p.x;
      if (p.x > hi) hi = p.x;
    }
    pos.set(n.id, { x: (lo + hi) / 2, y: depth * SLOT_Y });
  }
  for (let i = 0; i < roots.length; i++) walk(roots[i], 0);
  const edges = [];
  children.forEach(function (kids, parentId) {
    for (let i = 0; i < kids.length; i++) {
      edges.push({ from: parentId, to: kids[i].id, onPath: !!kids[i].onCurrentPath });
    }
  });
  return { pos: pos, edges: edges, byId: byId, nodes: nodes };
}

function edgePath(x1, y1, x2, y2) {
  const dy = Math.max(26, (y2 - y1) * 0.5);
  return 'M' + x1 + ' ' + y1 + ' C' + x1 + ' ' + (y1 + dy) + ', ' + x2 + ' ' + (y2 - dy) + ', ' + x2 + ' ' + y2;
}

/** Bring the Chat view forward; the first conversation tab is always Chat. */
function showChat() {
  const g = realGlobal();
  if (!g || !g.document) return;
  const tab = g.document.querySelector('[role=tab]');
  if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
}

/**
 * After a graph click lands in a session, glide the chat to the version's own
 * message and flash it. Polls because the session view mounts asynchronously.
 */
function flashTurn(sessionId, turn, tries) {
  const g = realGlobal();
  if (!g || !g.document) return;
  const el = g.document.querySelector(
    '.mtx-row[data-session="' + sessionId + '"][data-turn="' + String(turn) + '"]');
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('mtx-flash');
    void el.offsetWidth;
    el.classList.add('mtx-flash');
    return;
  }
  if (tries > 0) setTimeout(function () { flashTurn(sessionId, turn, tries - 1); }, 160);
}

/* ------------------------------------------------------------------ css -- */

const CSS = [
  // User bubble replica: right-aligned rounded panel like the host's, with a
  // hover-revealed edit control to its left, ChatGPT-style. Surface, corners
  // and text follow the tokens of DSH's own bubble, which shows the message
  // while it is being sent, so nothing changes when this one takes its place.
  '.mtx-row{display:flex;flex-direction:column;align-items:flex-end;gap:6px}',
  '.mtx-line{display:flex;align-items:flex-start;gap:8px;max-width:min(85%,720px)}',
  '.mtx-native-images{display:flex;justify-content:flex-end;width:100%;min-width:0}',
  '.mtx-edit-btn{flex:none;margin-top:8px;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;opacity:0;transition:opacity 120ms ease,background 120ms ease}',
  '.mtx-row:hover .mtx-edit-btn{opacity:1}',
  '.mtx-edit-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
  '.mtx-bubble{background:var(--dsw-specific-bubble,var(--dsw-alias-interactive-bg-hover,rgba(140,140,150,.14)));border-radius:var(--dsw-radius-xl,16px);padding:10px 16px;font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}',
  '.mtx-img{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-top:4px}',
  '.mtx-thumbs{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:8px}',
  '.mtx-thumb{display:block;max-width:100%;border:0;padding:0;background:none;cursor:zoom-in}',
  '.mtx-thumb img{display:block;max-width:100%;max-height:320px;border-radius:8px}',

  // Inline editor, ChatGPT-style: the bubble grows into an editing surface
  // with Cancel / Send below-right.
  '.mtx-editor{width:min(85%,720px);background:var(--dsw-specific-bubble,var(--dsw-alias-interactive-bg-hover,rgba(140,140,150,.14)));border-radius:var(--dsw-radius-xl,16px);padding:12px 16px;display:flex;flex-direction:column;gap:10px}',
  '.mtx-textarea{width:100%;min-height:72px;resize:vertical;border:0;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px))}',
  '.mtx-editor-actions{display:flex;justify-content:flex-end;gap:8px}',
  // Attachments being edited sit above the text, as the bubble shows them; the
  // add-image control sits at the left of the bottom row in every style.
  '.mtx-editor-bar{display:flex;align-items:center;justify-content:space-between;gap:8px}',
  '.mtx-chips{display:flex;flex-wrap:wrap;gap:8px}',
  '.mtx-chip{position:relative;flex:none;width:64px;height:64px;border-radius:10px;overflow:hidden;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 16%,transparent);color:var(--dsw-alias-label-secondary,#888)}',
  '.mtx-chip[data-kind=file]{width:auto;max-width:220px;height:40px;padding:0 30px 0 12px;font-size:12px}',
  '.mtx-chip img{display:block;width:100%;height:100%;object-fit:cover}',
  '.mtx-chip-name{min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;padding:0 6px}',
  '.mtx-chip-x{position:absolute;top:4px;right:4px;width:20px;height:20px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:50%;background:rgba(0,0,0,.62);color:#fff;font-size:13px;line-height:1;cursor:pointer}',
  '.mtx-chip[data-kind=file] .mtx-chip-x{top:10px}',
  '.mtx-chip-x:hover{background:rgba(0,0,0,.8)}',
  '.mtx-chip-x[disabled]{opacity:.5;cursor:default}',
  '.mtx-btn{padding:6px 16px;border-radius:999px;border:1px solid var(--dsw-alias-border-secondary,rgba(128,128,128,.3));background:transparent;font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);cursor:pointer}',
  '.mtx-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
  '.mtx-btn[data-primary]{background:var(--dsw-alias-accent-primary,#4b8dff);border-color:transparent;color:#fff}',
  '.mtx-btn[data-primary]:hover{filter:brightness(1.08)}',
  '.mtx-btn[disabled]{opacity:.5;cursor:default}',
  '.mtx-error{font-size:12px;color:var(--dsw-alias-status-error,#e5484d)}',

  // Version ring, under the bubble: ‹ 2/3 ›.
  '.mtx-ring{display:flex;align-items:center;gap:2px;font-size:12px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
  '.mtx-ring button{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-size:14px}',
  '.mtx-ring button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
  '.mtx-ring button[disabled]{opacity:.35;cursor:default}',

  // Versions graph: a pannable canvas with spring-arranged cards and bezier
  // edges. Cursor communicates state: grab on canvas, pointer on cards.
  '.mtx-graph{position:relative;height:100%;overflow:hidden;cursor:grab;background-image:radial-gradient(color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent) 1px,transparent 1px);background-size:26px 26px;touch-action:none;user-select:none}',
  '.mtx-graph[data-panning]{cursor:grabbing}',
  '.mtx-world{position:absolute;left:0;top:0;will-change:transform}',
  '.mtx-edges{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}',
  '.mtx-edge{fill:none;stroke:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 45%,transparent);stroke-width:1.5}',
  '.mtx-edge[data-path]{stroke:var(--dsw-alias-accent-primary,#4b8dff);stroke-width:2}',
  '.mtx-card{position:absolute;left:0;top:0;width:176px;box-sizing:border-box;display:flex;align-items:flex-start;gap:8px;padding:10px 12px;border-radius:13px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 10%,var(--dsw-alias-bg-base,Canvas));box-shadow:0 2px 10px rgba(0,0,0,.14);cursor:pointer;will-change:transform;transition:box-shadow 180ms ease,border-color 180ms ease}',
  '.mtx-card:hover{box-shadow:0 6px 22px rgba(0,0,0,.24);border-color:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 55%,transparent)}',
  '.mtx-card[data-current]{border-color:var(--dsw-alias-accent-primary,#4b8dff);box-shadow:0 0 0 1px var(--dsw-alias-accent-primary,#4b8dff),0 6px 24px color-mix(in srgb,var(--dsw-alias-accent-primary,#4b8dff) 30%,transparent)}',
  '.mtx-card[data-dragging]{cursor:grabbing;box-shadow:0 14px 34px rgba(0,0,0,.3);z-index:3}',
  '.mtx-card[data-deleted]{opacity:.55;border-style:dashed;cursor:default}',
  '.mtx-card[data-archived]{opacity:.72}',
  '.mtx-card[data-deleted]:hover{box-shadow:0 2px 10px rgba(0,0,0,.14);border-color:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent)}',
  '.mtx-card-icon{flex:none;width:24px;height:24px;display:flex;align-items:center;justify-content:center;border-radius:8px;font-size:12px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 18%,transparent);color:var(--dsw-alias-label-secondary,#bbb)}',
  '.mtx-card[data-path] .mtx-card-icon{background:color-mix(in srgb,var(--dsw-alias-accent-primary,#4b8dff) 20%,transparent);color:var(--dsw-alias-accent-primary,#4b8dff)}',
  '.mtx-card-main{min-width:0;flex:1}',
  '.mtx-card-title{font-size:12.5px;font-weight:600;line-height:17px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.mtx-card-sub{font-size:11px;line-height:15px;margin-top:2px;color:var(--dsw-alias-label-tertiary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
  '.mtx-graph-tools{position:absolute;top:12px;right:14px;display:flex;gap:6px;z-index:4}',
  '.mtx-tool{width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent);background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-secondary,#bbb);cursor:pointer;font-size:14px}',
  '.mtx-tool:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
  '.mtx-empty{position:absolute;left:0;right:0;bottom:26px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12.5px;pointer-events:none}',
  '.mtx-graph .mtx-link{position:absolute;right:14px;bottom:10px;font-size:12px;color:var(--dsw-alias-label-tertiary);text-decoration:none;z-index:4}',
  '.mtx-link:hover{color:var(--dsw-alias-label-primary)}',
  '.mtx-error{font-size:12px;color:var(--dsw-alias-status-error,#e5484d)}',
  '.mtx-graph .mtx-error{position:absolute;left:14px;top:16px;z-index:4}',

  // Flash highlight when a graph click lands on its message; it fades back to
  // the bubble's own surface.
  '@keyframes mtx-flash-kf{0%,55%{background:color-mix(in srgb,var(--dsw-alias-accent-primary,#4b8dff) 22%,transparent)}}',
  '.mtx-flash .mtx-bubble{animation:mtx-flash-kf 1.4s ease-out}',

  /* ---- action row, below the bubble ------------------------------------ */
  // All three references put the message controls BELOW the bubble, not
  // beside it. What differs is which controls exist and whether they are
  // always visible or revealed on hover.
  '.mtx-actions{display:flex;align-items:center;gap:2px;margin-top:1px}',
  '.mtx-act{width:26px;height:26px;padding:0;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
  '.mtx-act:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
  '.mtx-act[disabled]{opacity:.4;cursor:default}',
  // ChatGPT and Claude reveal the controls on hover; DeepSeek keeps them out,
  // which is also how DSH itself behaves.
  'html[data-mtx-style=chatgpt] .mtx-actions,html[data-mtx-style=claude] .mtx-actions{opacity:0;transition:opacity 120ms ease}',
  'html[data-mtx-style=chatgpt] .mtx-row:hover .mtx-actions,html[data-mtx-style=chatgpt] .mtx-row:focus-within .mtx-actions,',
  'html[data-mtx-style=claude] .mtx-row:hover .mtx-actions,html[data-mtx-style=claude] .mtx-row:focus-within .mtx-actions{opacity:1}',
  // Only Claude offers a retry control on the user message.
  '.mtx-act[data-act=retry]{display:none}',
  'html[data-mtx-style=claude] .mtx-act[data-act=retry]{display:inline-flex}',

  /* ---- editor button placement ----------------------------------------- */
  // ChatGPT and DeepSeek keep Cancel/Send INSIDE the editor box. Claude puts
  // them OUTSIDE, below it, and names the primary action Save.
  '.mtx-editor-outside{display:none;justify-content:flex-end;align-items:center;gap:8px;margin-top:8px;width:min(85%,720px)}',
  'html[data-mtx-style=claude] .mtx-editor-actions{display:none}',
  'html[data-mtx-style=claude] .mtx-editor-outside{display:flex}',


  /* ---- settings section ------------------------------------------------ */
  '.mtx-set{display:flex;flex-direction:column;gap:12px;max-width:560px;font-size:14px;color:var(--dsw-alias-label-primary)}',
  '.mtx-set-row{display:flex;align-items:center;justify-content:space-between;gap:12px}',
  '.mtx-set-label{font-size:13px}',
  '.mtx-select{border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 34%,transparent);background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;padding:6px 10px;outline:none;cursor:pointer}',
  '.mtx-set-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
  '.mtx-preview{margin-top:2px;padding:18px 16px 16px;border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 7%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 16%,transparent);pointer-events:none}',
  '.mtx-preview .mtx-editor{margin-top:12px}',
  '.mtx-preview .mtx-textarea{min-height:auto}',
  '.mtx-preview .mtx-actions{opacity:1!important}',
  '.mtx-set-link{align-self:flex-end;font-size:12px;color:var(--dsw-alias-label-tertiary);text-decoration:none;pointer-events:auto}',
  '.mtx-set-link:hover{color:var(--dsw-alias-label-primary)}',
].join('');

return {
  // Module dependencies load code; Cordis injection waits for its services.
  // The session controller becomes ready asynchronously after connection.
  inject: ['slots', 'sessions', 'locale', 'uiWorkspace'],
  apply(ctx) {
    const slots = ctx.get('slots');
    if (slots === undefined) {
      throw new Error('[dsh-plugin-message-edit] Missing DSH slots service. Check dsh.client.inject and restart DSH.');
    }
    ctx.effect(function () { return styles.insert(CSS); });
    // Reflect the chosen edit style onto <html> now and on every change.
    ctx.effect(function () { syncStyleAttribute(); return styleStore.subscribe(syncStyleAttribute); });

    const sessions = ctx.get('sessions');
    const uiWorkspace = ctx.get('uiWorkspace');
    if (!sessions || !sessions.list || !uiWorkspace || typeof uiWorkspace.openSession !== 'function') {
      throw new Error('[dsh-plugin-message-edit] Missing DSH sessions or uiWorkspace navigation service. Check client dependencies and restart DSH.');
    }
    // DSH 0.2 keeps catalog data in sessions and navigation in uiWorkspace.
    const navigation = { list: sessions.list, openVersion: id => uiWorkspace.openSession(id) };
    installSidebarGrouping(slots);
    installFamilyRename(slots, sessions);

    ctx.effect(function () {
      if (sessions && sessions.list && typeof sessions.list.subscribe === 'function') {
        return sessions.list.subscribe(function () { treeStore.invalidate(); });
      }
    });

    // Session-list state straight from the service, so this works no matter
    // what props the host chooses to pass slot components.
    function useSessionList() {
      const [, force] = React.useReducer(function (x) { return x + 1; }, 0);
      React.useEffect(function () {
        if (!sessions || !sessions.list || typeof sessions.list.subscribe !== 'function') return undefined;
        return sessions.list.subscribe(force);
      }, []);
      return sessions && sessions.list && typeof sessions.list.getSnapshot === 'function'
        ? sessions.list.getSnapshot()
        : { byId: {} };
    }

    const I18N_NS = 'dsh-plugin-message-tree';
    const I18N = {
      en: {
        view: 'Versions',
        edit: 'Edit message',
        cancel: 'Cancel',
        send: 'Send',
        save: 'Save',
        copy: 'Copy',
        copied: 'Copied',
        retry: 'Retry this turn',
        regen: 'Regenerate from here',
        original: 'Original conversation',
        turn: 'Turn {turn}',
        edited: 'Edited turn {turn}',
        retried: 'Regenerated turn {turn}',
        branch: 'Branch',
        refresh: 'Refresh',
        fit: 'Center view',
        empty: 'No versions yet — edit any of your messages to branch this conversation. Drag to pan, scroll to zoom.',
        images: '{count} image(s) kept as-is',
        imageLoading: 'Loading image…',
        imageUnavailable: 'Image unavailable',
        imageOpen: 'Open image',
        nav: 'Message Edit',
        styleLabel: 'Edit interface style',
        styleHint: 'Where the message controls sit and which ones appear. Changes apply live.',
        style_chatgpt: 'ChatGPT',
        style_deepseek: 'DeepSeek',
        style_claude: 'Claude',
        styleDesc_chatgpt: 'Copy and edit under the bubble, revealed on hover. Cancel and Send sit inside the editor.',
        styleDesc_deepseek: 'Copy and edit under the bubble, always visible — closest to DSH itself. Cancel and Send sit inside the editor.',
        styleDesc_claude: 'Retry, edit and copy under the bubble, revealed on hover. Cancel and Save sit below the editor.',
        deletedVersion: 'Deleted version',
        archivedTag: 'Archived',
        foldSidebarLabel: 'Group versions into one sidebar entry',
        foldSidebarHint: 'Keep all branches in the Versions tree while showing only the original conversation in the sidebar and search results. Renaming the entry renames every version.',
        openVersionLabel: 'Open a conversation at',
        openVersion_recent: 'The most recently active version',
        openVersion_last: 'The version I last viewed',
        openVersion_root: 'The original',
        openVersionHint_recent: 'Opening a conversation goes to the version with the latest activity, the way DeepSeek returns to the newest branch. A version that needs you (an approval or an unread reply), or the one a search match came from, still opens first.',
        openVersionHint_last: 'Opening a conversation returns to the version you last had open in this browser. A version that needs you (an approval or an unread reply), or the one a search match came from, still opens first.',
        openVersionHint_root: 'Opening a conversation always goes to the original. A version that needs you (an approval or an unread reply), or the one a search match came from, still opens first.',
        stopOnEditLabel: 'Stop the running reply when I edit',
        stopOnEditHint: 'Editing or retrying cancels every reply still being generated in this conversation before branching, including other versions, so no superseded answer keeps spending tokens. This also lets you edit mid-reply. Off leaves them running.',
        contextTooLong: 'This message and the conversation before it come to about {tokens} tokens, more than the model\'s {window}-token context window, so a new version could not reply. Edit or retry an earlier message instead.',
        previewUser: 'Rewrite this paragraph to be more concise.',
        addImages: 'Add images',
        removeAttachment: 'Remove',
        imageTooMany: 'A message can carry at most {count} images.',
        imageTooLarge: 'An image is too large to send. Use a smaller one.',
        imageType: 'Only PNG, JPEG, WebP or GIF images that open correctly can be added.',
        imageModel: 'This conversation\'s model does not accept images.',
        imageTurn: '{count} image(s)',
      },
      zh: {
        view: '版本',
        edit: '编辑消息',
        cancel: '取消',
        send: '发送',
        save: '保存',
        copy: '复制',
        copied: '已复制',
        retry: '重试本轮',
        regen: '从这里重新生成',
        original: '原始对话',
        turn: '第 {turn} 轮',
        edited: '编辑了第 {turn} 轮',
        retried: '重新生成第 {turn} 轮',
        branch: '分支',
        refresh: '刷新',
        fit: '居中显示',
        empty: '还没有版本——编辑任意一条你的消息即可创建分支。拖动平移，滚轮缩放。',
        images: '{count} 张图片将原样保留',
        imageLoading: '图片加载中…',
        imageUnavailable: '图片不可用',
        imageOpen: '打开图片',
        nav: '消息编辑',
        styleLabel: '编辑界面风格',
        styleHint: '消息操作按钮的位置与种类。修改即时生效。',
        style_chatgpt: 'ChatGPT',
        style_deepseek: 'DeepSeek',
        style_claude: 'Claude',
        styleDesc_chatgpt: '气泡下方为复制与编辑，悬停时显示；「取消 / 发送」位于编辑框内部。',
        styleDesc_deepseek: '气泡下方为复制与编辑，始终显示——最接近 DSH 原生；「取消 / 发送」位于编辑框内部。',
        styleDesc_claude: '气泡下方为重试、编辑与复制，悬停时显示；「取消 / 保存」位于编辑框下方。',
        deletedVersion: '已删除的版本',
        archivedTag: '已归档',
        foldSidebarLabel: '侧栏同一对话只显示一个入口',
        foldSidebarHint: '侧栏和搜索合并同一对话的分支，所有版本仍可在版本树中查看和切换。重命名该入口会同时重命名所有版本。',
        openVersionLabel: '打开对话时进入',
        openVersion_recent: '最近活跃的版本',
        openVersion_last: '上次查看的版本',
        openVersion_root: '原始对话',
        openVersionHint_recent: '打开对话时进入最近有活动的版本，与 DeepSeek 回到最新分支的方式一致。需要你处理的版本（待审批或未读回复）或搜索命中的版本仍会优先打开。',
        openVersionHint_last: '打开对话时回到你在此浏览器中上次查看的版本。需要你处理的版本（待审批或未读回复）或搜索命中的版本仍会优先打开。',
        openVersionHint_root: '打开对话时总是进入原始对话。需要你处理的版本（待审批或未读回复）或搜索命中的版本仍会优先打开。',
        stopOnEditLabel: '编辑时中止正在生成的回复',
        stopOnEditHint: '编辑或重试时，先取消该会话中所有仍在生成的回复（包括其它版本）再分支，避免被取代的回答继续消耗额度；同时允许在回复过程中直接编辑。关闭后它们会继续跑完。',
        contextTooLong: '这条消息连同之前的对话约 {tokens} token，超过模型 {window} token 的上下文窗口，新版本将无法回复。请编辑或重试更早的消息。',
        previewUser: '把这段话改写得更简洁一些。',
        addImages: '添加图片',
        removeAttachment: '移除',
        imageTooMany: '一条消息最多可带 {count} 张图片。',
        imageTooLarge: '图片太大，无法发送。请换一张更小的图片。',
        imageType: '只能添加能正常打开的 PNG、JPEG、WebP 或 GIF 图片。',
        imageModel: '此对话的模型不支持图片输入。',
        imageTurn: '{count} 张图片',
      },
      ru: {
        view: 'Версии',
        edit: 'Редактировать сообщение',
        cancel: 'Отмена',
        send: 'Отправить',
        save: 'Сохранить',
        copy: 'Копировать',
        copied: 'Скопировано',
        retry: 'Повторить этот ход',
        regen: 'Сгенерировать заново отсюда',
        original: 'Исходный разговор',
        turn: 'Ход {turn}',
        edited: 'Изменён ход {turn}',
        retried: 'Перегенерирован ход {turn}',
        branch: 'Ветка',
        refresh: 'Обновить',
        fit: 'По центру',
        empty: 'Версий пока нет — отредактируйте любое своё сообщение, чтобы создать ветку. Тяните для панорамы, колесо — масштаб.',
        images: 'Изображений сохранено как есть: {count}',
        imageLoading: 'Загрузка изображения…',
        imageUnavailable: 'Изображение недоступно',
        imageOpen: 'Открыть изображение',
        nav: 'Редактирование сообщений',
        styleLabel: 'Стиль интерфейса редактирования',
        styleHint: 'Расположение и набор кнопок у сообщений. Изменения применяются сразу.',
        style_chatgpt: 'ChatGPT',
        style_deepseek: 'DeepSeek',
        style_claude: 'Claude',
        styleDesc_chatgpt: 'Копировать и редактировать под пузырём, появляются при наведении. «Отмена» и «Отправить» внутри редактора.',
        styleDesc_deepseek: 'Копировать и редактировать под пузырём, всегда видны — ближе всего к самому DSH. «Отмена» и «Отправить» внутри редактора.',
        styleDesc_claude: 'Повторить, редактировать и копировать под пузырём, появляются при наведении. «Отмена» и «Сохранить» под редактором.',
        deletedVersion: 'Удалённая версия',
        archivedTag: 'В архиве',
        foldSidebarLabel: 'Объединять версии в одну строку боковой панели',
        foldSidebarHint: 'Показывать исходный разговор в списке и поиске, сохраняя все ветки в дереве версий. Переименование строки переименовывает все версии.',
        openVersionLabel: 'Открывать разговор на',
        openVersion_recent: 'Последней активной версии',
        openVersion_last: 'Последней просмотренной версии',
        openVersion_root: 'Исходной версии',
        openVersionHint_recent: 'Разговор открывается на версии с самой свежей активностью — так DeepSeek возвращается к новейшей ветке. Версия, которая ждёт вас (подтверждение или непрочитанный ответ), или версия из результата поиска по-прежнему открывается первой.',
        openVersionHint_last: 'Разговор открывается на версии, которую вы последней смотрели в этом браузере. Версия, которая ждёт вас (подтверждение или непрочитанный ответ), или версия из результата поиска по-прежнему открывается первой.',
        openVersionHint_root: 'Разговор всегда открывается на исходной версии. Версия, которая ждёт вас (подтверждение или непрочитанный ответ), или версия из результата поиска по-прежнему открывается первой.',
        stopOnEditLabel: 'Останавливать текущий ответ при редактировании',
        stopOnEditHint: 'При редактировании или повторе отменить все ещё генерирующиеся ответы в этом разговоре, включая другие версии, прежде чем создавать ветку. Это же позволяет редактировать во время ответа. Выключено — они продолжают генерироваться.',
        contextTooLong: 'Это сообщение вместе с предыдущим разговором занимает около {tokens} токенов — больше окна контекста модели ({window} токенов), поэтому новая версия не сможет ответить. Отредактируйте или повторите более раннее сообщение.',
        previewUser: 'Перепиши этот абзац короче.',
        addImages: 'Добавить изображения',
        removeAttachment: 'Удалить',
        imageTooMany: 'Максимум изображений в одном сообщении: {count}.',
        imageTooLarge: 'Изображение слишком большое для отправки. Выберите изображение поменьше.',
        imageType: 'Добавить можно только изображения PNG, JPEG, WebP или GIF, которые открываются без ошибок.',
        imageModel: 'Модель этого разговора не принимает изображения.',
        imageTurn: 'Изображений: {count}',
      },
    };
    let t = function (key, params) {
      let out = I18N.en[key] || key;
      if (params) for (const k in params) out = out.replace('{' + k + '}', String(params[k]));
      return out;
    };
    try {
      const locale = ctx.get('locale');
      if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
        ctx.effect(function () { return locale.register(I18N_NS, I18N); });
        t = locale.bind(I18N_NS);
        // Dictionaries do not add selectable languages to DSH's catalog.
        // Respect an existing language pack and dispose only our own entry.
        if (typeof locale.addLanguage === 'function' && typeof locale.getSnapshot === 'function'
          && !locale.getSnapshot().locales.some(function (language) { return language.id.toLowerCase() === 'ru'; })) {
          ctx.effect(function () { return locale.addLanguage({ id: 'ru', label: 'Русский', fallback: 'en' }); });
        }
      }
    } catch (e) {
      console.warn('[dsh-plugin-message-edit] Failed to register translations; using English.', e);
    }

    function PencilIcon() {
      return React.createElement('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        React.createElement('path', {
          d: 'M11.1 2.4a1.6 1.6 0 012.3 2.3l-7.2 7.2-3 .8.8-3 7.1-7.3z',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round',
        }));
    }

    function CopyIcon() {
      return React.createElement('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        React.createElement('rect', {
          x: 5.4, y: 5.4, width: 8.2, height: 8.2, rx: 2,
          stroke: 'currentColor', strokeWidth: 1.3,
        }),
        React.createElement('path', {
          d: 'M10.6 5.2V4.2a1.8 1.8 0 00-1.8-1.8H4.2a1.8 1.8 0 00-1.8 1.8v4.6a1.8 1.8 0 001.8 1.8h1',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
        }));
    }

    function RetryIcon() {
      return React.createElement('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        React.createElement('path', {
          d: 'M13.2 8a5.2 5.2 0 11-1.6-3.75',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
        }),
        React.createElement('path', {
          d: 'M13.4 2.3v3.1h-3.1',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    function ImageIcon() {
      return React.createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        React.createElement('rect', {
          x: 2.2, y: 2.8, width: 11.6, height: 10.4, rx: 2,
          stroke: 'currentColor', strokeWidth: 1.3,
        }),
        React.createElement('circle', { cx: 5.9, cy: 6.4, r: 1.2, fill: 'currentColor' }),
        React.createElement('path', {
          d: 'M2.6 11.6l3.2-3 2.4 2.2 2.2-2 3 2.8',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    /** Editor text for a failed edit or retry; known refusals are localized. */
    function operationError(e) {
      if (e && e.code === 'context-window') {
        const n = function (value) { return Number(value).toLocaleString(); };
        return t('contextTooLong', { tokens: n(e.tokens), window: n(e.window) });
      }
      if (e && e.code === 'attachment') {
        switch (e.reason) {
          case 'TOO_MANY_IMAGES':
            if (e.limit !== undefined && e.limit !== null) return t('imageTooMany', { count: e.limit });
            break;
          case 'IMAGE_TOO_LARGE':
          case 'IMAGES_TOO_LARGE':
          case 'IMAGE_TOO_MANY_PIXELS':
          case 'IMAGE_DIMENSION_TOO_LARGE':
            return t('imageTooLarge');
          case 'UNSUPPORTED_IMAGE_TYPE':
          case 'IMAGE_TYPE_MISMATCH':
          case 'INVALID_IMAGE':
            return t('imageType');
          case 'MODEL_DOES_NOT_SUPPORT_IMAGES':
            return t('imageModel');
        }
      }
      return String(e && e.message || e);
    }

    /** Ring beneath a bubble: ‹ i/m › switching whole version sessions. */
    function VersionRing(props) {
      const ring = props.ring;
      if (!ring) return null;
      const go = function (delta) {
        const next = ring.alternatives[ring.index + delta];
        if (next) openChosenVersion(navigation, props.versions || ring.alternatives, next);
      };
      return React.createElement('div', { className: 'mtx-ring' },
        React.createElement('button', {
          type: 'button', disabled: ring.index <= 0,
          onClick: function () { go(-1); },
        }, '‹'),
        React.createElement('span', null, (ring.index + 1) + '/' + ring.alternatives.length),
        React.createElement('button', {
          type: 'button', disabled: ring.index >= ring.alternatives.length - 1,
          onClick: function () { go(1); },
        }, '›')
      );
    }

    /**
     * The URL DSH's loader gives one stored image: null while loading,
     * { url: null } when unavailable. `fail` marks a URL that did not decode.
     */
    function useImageUrl(attachment, loadImage) {
      // Associate state with both inputs. A session switch can reuse a component
      // and an attachment while replacing the authorized loader; never show the
      // previous session's URL, even on the render before effect cleanup.
      const [result, setResult] = React.useState(null);
      const current = result && result.attachment === attachment && result.loadImage === loadImage ? result : null;
      React.useEffect(function () {
        let alive = true;
        function finish(url) {
          if (alive) setResult({ attachment, loadImage, url: typeof url === 'string' && url.trim() ? url : null });
        }
        if (!attachment || typeof loadImage !== 'function') {
          finish(null);
          return undefined;
        }
        // peek is only a synchronous optimization; a failed cache read must not
        // prevent an authoritative load. The host owns/revokes its object URLs.
        let cached;
        try { cached = typeof loadImage.peek === 'function' ? loadImage.peek(attachment) : undefined; } catch (e) {}
        if (typeof cached === 'string' && cached.trim()) finish(cached);
        else Promise.resolve().then(function () { return loadImage(attachment); }).then(finish, function () { finish(null); });
        return function () { alive = false; };
      }, [attachment, loadImage]);
      return { current, fail: function () { setResult({ attachment, loadImage, url: null }); } };
    }

    function ImageThumb({ attachment, loadImage }) {
      const { current, fail } = useImageUrl(attachment, loadImage);
      const url = current && current.url;
      if (!url) return React.createElement('span', { className: 'mtx-img', role: 'status' },
        (attachment && attachment.name ? attachment.name + ': ' : '') + t(current ? 'imageUnavailable' : 'imageLoading'));
      return React.createElement('button', {
        type: 'button', className: 'mtx-thumb', title: t('imageOpen'),
        onClick: function () { const g = realGlobal(); if (g) g.open(url, '_blank', 'noopener,noreferrer'); },
      }, React.createElement('img', {
        src: url, alt: attachment.name || t('imageOpen'), loading: 'lazy',
        onError: fail,
      }));
    }

    /** A kept image in the editor: its thumbnail, or its name or an icon while there is none. */
    function ChipImage({ attachment, loadImage }) {
      const { current, fail } = useImageUrl(attachment, typeof loadImage === 'function' ? loadImage : undefined);
      const url = current && current.url;
      if (url) return React.createElement('img', { src: url, alt: attachment.name || '', onError: fail });
      return attachment.name ? React.createElement('span', { className: 'mtx-chip-name' }, attachment.name) : ImageIcon();
    }

    /** An image added in the editor: its preview, or its name or an icon when that does not decode. */
    function AddedImage({ url, name }) {
      const [failed, setFailed] = React.useState(false);
      if (url && !failed) return React.createElement('img', { src: url, alt: name, onError: function () { setFailed(true); } });
      return name ? React.createElement('span', { className: 'mtx-chip-name' }, name) : ImageIcon();
    }

    /** One attachment of the message being edited, with its remove control. */
    function AttachmentChip({ kind, title, busy, onRemove, children }) {
      return React.createElement('div', { className: 'mtx-chip', 'data-kind': kind, title: title || undefined },
        children,
        React.createElement('button', {
          type: 'button', className: 'mtx-chip-x', 'data-act': 'remove-attachment', disabled: busy,
          title: t('removeAttachment'), 'aria-label': t('removeAttachment') + (title ? ' ' + title : ''), onClick: onRemove,
        }, '×'));
    }

    function MessageAttachments({ attachments, images, count, loadImage, renderMessageImages, renderFactorySlot, sessionId }) {
      if (!count && !attachments.length) return null;
      const missing = count - images.length;
      const notice = missing > 0 ? React.createElement('span', { className: 'mtx-img', role: 'status' }, t('imageUnavailable')) : null;
      const files = attachments.filter(function (part) { return part.type === 'file'; }).map(function (part, index) {
        return React.createElement('span', { key: index, className: 'mtx-img' }, part.file.name);
      });
      const fallbackImages = !images.length ? null : typeof loadImage === 'function'
        ? React.createElement('div', { className: 'mtx-thumbs' }, images.map(function (part, index) {
          return React.createElement(ImageThumb, { key: index, attachment: part.attachment, loadImage });
        }))
        : React.createElement('div', { className: 'mtx-img' }, t('images', { count: images.length }));
      const fallback = React.createElement(React.Fragment, null, fallbackImages, files);
      let gallery;
      if (images.length && typeof renderMessageImages === 'function') {
        gallery = React.createElement(React.Fragment, null, renderMessageImages({ images, align: 'end' }), files);
      } else if (attachments.length && typeof renderFactorySlot === 'function'
        && (!images.length || typeof loadImage === 'function')) {
        // The host content factory owns image galleries and file cards. Imported
        // file references may have no bytes, but their metadata still belongs here.
        gallery = renderFactorySlot('conversation.chat.user.content', {
          content: { text: '', attachments, extraBlocks: [] }, loadImage,
        }, { fallback });
      } else {
        gallery = fallback;
      }
      return React.createElement(React.Fragment, { key: sessionId }, gallery, notice);
    }

    function UserMessageView(props) {
      const node = props.node;
      const data = node.data || {};
      const text = contentText(data.content);
      const images = imageCount(data.content);
      const attachments = attachmentParts(data.content);
      const messageImages = attachments.filter(function (part) { return part.type === 'image'; }).map(function (part) { return part.image; });
      // The reusable host content factory owns an entire user-content stack,
      // including a percentage width limit. Give it the full row as its sizing
      // context, rather than nesting that stack inside our shrink-to-fit bubble.
      const nativeAttachments = attachments.length > 0
        && (!messageImages.length || typeof props.renderMessageImages !== 'function')
        && (!messageImages.length || typeof props.loadImage === 'function') && typeof props.renderFactorySlot === 'function';
      const sessionId = props.sessionId !== undefined ? props.sessionId : (node.sessionId);
      // location.turn is a turn-group object ({turn, start, end, steps}); the
      // turn number lives one level down.
      const rawTurn = node.location ? node.location.turn : undefined;
      const turn = typeof rawTurn === 'number' ? rawTurn
        : (rawTurn && typeof rawTurn.turn === 'number' ? rawTurn.turn : undefined);
      const list = useSessionList();
      const summary = sessionId !== undefined ? list.byId[sessionId] : undefined;
      const running = !!(summary && summary.running);
      const tree = useTree(sessionId);
      const ring = typeof turn === 'number' ? ringFor(tree && tree.versions, sessionId, turn) : null;

      // Remember which branch of this family is open, and when we land back on
      // the family root, open the version the "open a conversation at" choice
      // names. Runs per bubble, so every step is either idempotent or guarded
      // — see activePathStore.
      const versions = tree && tree.versions;
      const prefs = usePrefs();
      React.useEffect(function () {
        const mode = prefs.openVersion;
        if (mode === 'root') return;
        if (!versions || sessionId === undefined) return;
        const root = rootOf(versions, sessionId);
        if (!root) return;
        if (sessionId !== root) {
          // Arrived at a branch: any restore we kicked off has landed, and in
          // "last viewed" mode it is now the remembered view.
          pendingRestore.delete(root);
          if (mode === 'last') activePathStore.set(root, sessionId);
          return;
        }
        // On the root. Don't record while a restore we triggered is still in
        // flight, or we would overwrite the target with the root we are leaving.
        if (pendingRestore.has(root)) return;
        let targetId;
        if (mode === 'last') {
          const remembered = activePathStore.get(root);
          if (!remembered || remembered === root) return;
          if (restoredFamilies.has(root)) {
            // Already restored once this page load and the user walked back to
            // the root deliberately — honour that as the new selection.
            activePathStore.set(root, root);
            return;
          }
          targetId = remembered;
        } else {
          // Decide once, on arrival: activity elsewhere in the family must
          // never pull a reader away from the original while it is open.
          if (restoredFamilies.has(root)) return;
          restoredFamilies.add(root);
          const byId = sessions.list.getSnapshot().byId || {};
          targetId = recentVersion(versions.filter(function (v) {
            return !v.deleted && !v.archived;
          }).map(function (v) { return v.sessionId; }), byId);
          if (!targetId || targetId === root) return;
        }
        // Never chase a branch that no longer exists (a deleted branch may
        // still appear here as a non-openable ghost).
        const target = versions.find(function (v) { return v.sessionId === targetId; });
        if (!target || target.deleted || target.archived) return;
        restoredFamilies.add(root);
        pendingRestore.add(root);
        openVersionTarget(navigation, target);
      }, [versions, sessionId, navigation, prefs.openVersion]);

      const [editing, setEditing] = React.useState(false);
      const [draft, setDraft] = React.useState('');
      // Content indices of the attachments still in the edit, and images added to it.
      const [kept, setKept] = React.useState([]);
      const [added, setAdded] = React.useState([]);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [copied, setCopied] = React.useState(false);
      const fileInput = React.useRef(null);
      const addedRef = React.useRef(added);
      addedRef.current = added;
      // Previews of added images are object URLs: release them with the view.
      React.useEffect(function () {
        return function () { addedRef.current.forEach(function (item) { revokePreview(item.url); }); };
      }, []);

      // Editing used to require an idle session, because forking calls
      // `runMaintenance`, which throws while a turn is live. With stopOnEdit the
      // host cancels that turn first, so editing mid-answer is allowed — and is
      // the point: it stops the superseded turn instead of leaving it streaming.
      // A message of images alone is edited and retried like any other.
      const canEdit = (!running || prefs.stopOnEdit)
        && sessionId !== undefined && typeof turn === 'number' && (text !== '' || attachments.length > 0) && !editing;
      const emptyEdit = draft.trim() === '' && kept.length + added.length === 0;

      function beginEdit() {
        setDraft(text);
        setKept(attachmentIndices(data.content));
        setAdded([]);
        setError(null);
        setEditing(true);
      }

      function stopEditing() {
        added.forEach(function (item) { revokePreview(item.url); });
        setAdded([]);
        setEditing(false);
      }

      function addFiles(files) {
        const list = Array.prototype.slice.call(files || []);
        if (list.length === 0) return;
        const images = list.filter(isImageFile);
        setError(images.length < list.length ? t('imageType') : null);
        if (images.length === 0) return;
        setAdded(function (previous) {
          return previous.concat(images.map(function (file) {
            addedImageSeq += 1;
            return { id: addedImageSeq, file: file, url: previewUrl(file) };
          }));
        });
      }

      function removeAdded(item) {
        revokePreview(item.url);
        setAdded(function (previous) { return previous.filter(function (candidate) { return candidate !== item; }); });
      }

      function hasFiles(transfer) {
        return !!transfer && Array.prototype.indexOf.call(transfer.types || [], 'Files') !== -1;
      }

      async function submit() {
        const blockIndex = firstTextBlockIndex(data.content);
        // An unchanged draft is still a resend: it branches and regenerates.
        if (emptyEdit) { stopEditing(); return; }
        const original = attachmentIndices(data.content);
        // Unchanged attachments are left out, and the host keeps them exactly as they were.
        const changed = added.length > 0 || kept.length !== original.length;
        setBusy(true);
        setError(null);
        try {
          const encoded = await Promise.all(added.map(function (item) { return encodeImage(item.file); }));
          const result = await mutate({
            action: 'edit',
            sessionId: sessionId,
            eventSeq: data.seq,
            ...(blockIndex === -1 ? {} : { blockIndex: blockIndex }),
            text: draft,
            ...(changed ? { attachments: kept.map(function (index) { return { keep: index }; }).concat(encoded) } : {}),
            stopPrevious: prefs.stopOnEdit,
          });
          const currentTree = treeStore.get(sessionId);
          if (currentTree && Array.isArray(currentTree.versions)) {
            const sent = draft.trim() === '' ? '' : draft;
            const keptImages = kept.filter(function (index) { return data.content[index].type === 'image'; }).length;
            const newV = {
              sessionId: result.sessionId,
              parentSessionId: sessionId,
              targetTurn: turn,
              operation: 'edit',
              createdAt: Date.now(),
              current: true,
              onCurrentPath: true,
              after: sent,
              turns: [{ turn: turn, text: sent, images: keptImages + added.length, time: Date.now() }],
            };
            treeStore.setTree(result.sessionId, currentTree.versions.concat([newV]));
          }
          treeStore.load(result.sessionId);
          stopEditing();
          openWhenListed(navigation, result.sessionId);
        } catch (e) {
          setError(operationError(e));
        }
        setBusy(false);
      }

      async function retry() {
        if (typeof turn !== 'number') return;
        setBusy(true);
        setError(null);
        try {
          const result = await mutate({
            action: 'retry', sessionId: sessionId, turn: turn, stopPrevious: prefs.stopOnEdit,
          });
          const currentTree = treeStore.get(sessionId);
          if (currentTree && Array.isArray(currentTree.versions)) {
            const newV = {
              sessionId: result.sessionId,
              parentSessionId: sessionId,
              targetTurn: turn,
              operation: 'retry',
              createdAt: Date.now(),
              current: true,
              onCurrentPath: true,
              before: text,
              turns: [{ turn: turn, text: text, images: images, time: Date.now() }],
            };
            treeStore.setTree(result.sessionId, currentTree.versions.concat([newV]));
          }
          treeStore.load(result.sessionId);
          openWhenListed(navigation, result.sessionId);
        } catch (e) {
          setError(operationError(e));
        }
        setBusy(false);
      }

      function copy() {
        const g = realGlobal();
        try {
          if (g && g.navigator && g.navigator.clipboard) g.navigator.clipboard.writeText(text);
        } catch (e) {}
        setCopied(true);
        setTimeout(function () { setCopied(false); }, 1200);
      }

      if (editing) {
        // Both action rows are rendered; CSS shows the one this preset wants —
        // inside the box (ChatGPT, DeepSeek) or below it (Claude).
        const cancelButton = function (key) {
          return React.createElement('button', {
            key: key, type: 'button', className: 'mtx-btn', disabled: busy,
            onClick: stopEditing,
          }, t('cancel'));
        };
        const confirmButton = function (key, label) {
          return React.createElement('button', {
            key: key, type: 'button', className: 'mtx-btn', 'data-primary': '',
            disabled: busy || emptyEdit,
            onClick: submit,
          }, label);
        };
        const chips = kept.map(function (index) {
          const block = data.content[index];
          const name = block.attachment.name || '';
          return React.createElement(AttachmentChip, {
            key: 'kept-' + index, kind: block.type, title: name, busy: busy,
            onRemove: function () { setKept(kept.filter(function (candidate) { return candidate !== index; })); },
          }, block.type === 'image'
            ? React.createElement(ChipImage, { attachment: block.attachment, loadImage: props.loadImage })
            : React.createElement('span', { className: 'mtx-chip-name' }, name));
        }).concat(added.map(function (item) {
          return React.createElement(AttachmentChip, {
            key: 'added-' + item.id, kind: 'image', title: item.file.name, busy: busy,
            onRemove: function () { removeAdded(item); },
          }, React.createElement(AddedImage, { url: item.url, name: item.file.name }));
        }));
        return React.createElement('div', { className: 'mtx-row' },
          React.createElement('div', {
            className: 'mtx-editor',
            // Images dropped on the editor join this edit, not the composer's
            // draft. DSH counts a file drag's enter and leave events on the
            // document to show its full-page drop invitation; keeping every one
            // inside the editor out of that count hides the invitation here, and
            // a drop it never sees cannot leave it on screen.
            onDragEnter: function (e) {
              if (!hasFiles(e.dataTransfer)) return;
              e.preventDefault();
              e.stopPropagation();
            },
            onDragOver: function (e) {
              if (!hasFiles(e.dataTransfer)) return;
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
            },
            onDragLeave: function (e) {
              if (hasFiles(e.dataTransfer)) e.stopPropagation();
            },
            onDrop: function (e) {
              if (!hasFiles(e.dataTransfer)) return;
              e.preventDefault();
              e.stopPropagation();
              if (!busy) addFiles(e.dataTransfer.files);
            },
          },
            chips.length > 0 ? React.createElement('div', { className: 'mtx-chips' }, chips) : null,
            React.createElement('textarea', {
              className: 'mtx-textarea',
              value: draft,
              autoFocus: true,
              onChange: function (e) { setDraft(e.target.value); },
              onKeyDown: function (e) {
                if (e.key === 'Escape') stopEditing();
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
              },
              onPaste: function (e) {
                const clipboard = e.clipboardData;
                const files = Array.prototype.slice.call((clipboard && clipboard.files) || []).filter(isImageFile);
                if (files.length === 0 || busy) return;
                addFiles(files);
                // A pasted image alone adds the image; text pasted with it is pasted as usual.
                if (!clipboard.getData('text/plain')) e.preventDefault();
              },
            }),
            error ? React.createElement('div', { className: 'mtx-error' }, error) : null,
            React.createElement('div', { className: 'mtx-editor-bar' },
              React.createElement('button', {
                type: 'button', className: 'mtx-act', 'data-act': 'add-image', disabled: busy,
                title: t('addImages'), 'aria-label': t('addImages'),
                onClick: function () { if (fileInput.current) fileInput.current.click(); },
              }, ImageIcon()),
              React.createElement('input', {
                ref: fileInput, type: 'file', accept: IMAGE_TYPES.join(','), multiple: true, hidden: true,
                onChange: function (e) { addFiles(e.target.files); e.target.value = ''; },
              }),
              React.createElement('div', { className: 'mtx-editor-actions' },
                cancelButton('c-in'), confirmButton('s-in', t('send'))
              )
            )
          ),
          React.createElement('div', { className: 'mtx-editor-outside' },
            cancelButton('c-out'), confirmButton('s-out', t('save'))
          )
        );
      }

      const attachmentView = React.createElement(MessageAttachments, {
        attachments, images: messageImages, count: images, sessionId,
        loadImage: props.loadImage, renderMessageImages: props.renderMessageImages,
        renderFactorySlot: props.renderFactorySlot,
      });
      return React.createElement('div', { className: 'mtx-row', 'data-turn': turn, 'data-session': sessionId },
        nativeAttachments ? React.createElement('div', { className: 'mtx-native-images' }, attachmentView) : null,
        !nativeAttachments || text ? React.createElement('div', { className: 'mtx-line' },
          React.createElement('div', { className: 'mtx-bubble', 'data-text-interaction-source': text ? '' : undefined },
            text,
            nativeAttachments ? null : attachmentView
          )
        ) : null,
        // The controls sit under the bubble in all three references. Which
        // ones exist, and whether they wait for hover, is what differs.
        React.createElement('div', { className: 'mtx-actions' },
          React.createElement(VersionRing, { ring: ring, versions: versions }),
          React.createElement('button', {
            type: 'button', className: 'mtx-act', 'data-act': 'retry',
            title: t('retry'), disabled: !canEdit || busy, onClick: retry,
          }, RetryIcon()),
          React.createElement('button', {
            type: 'button', className: 'mtx-act', 'data-act': 'edit',
            title: t('edit'), disabled: !canEdit, onClick: beginEdit,
          }, PencilIcon()),
          React.createElement('button', {
            type: 'button', className: 'mtx-act', 'data-act': 'copy',
            title: copied ? t('copied') : t('copy'), onClick: copy,
          }, CopyIcon())
        ),
        error ? React.createElement('div', { className: 'mtx-error' }, error) : null
      );
    }

    /**
     * The Versions view: a live graph. Cards spring into a tidy tree, edges
     * follow every frame, the canvas pans and zooms, and clicking a card
     * jumps straight to that version's message.
     */
    function VersionsView(props) {
      const sessionId = props.sessionId;
      const tree = useTree(sessionId);
      const titles = useSessionList().byId;
      const versions = (tree && tree.versions) || [];

      const graphRef = React.useRef(null);
      const worldRef = React.useRef(null);
      const cardEls = React.useRef(new Map());
      const edgeEls = React.useRef(new Map());
      const springs = React.useRef(new Map());
      const layoutRef = React.useRef(null);
      const viewRef = React.useRef({ x: 60, y: 42, scale: 1 });
      const dragRef = React.useRef(null);
      const rafRef = React.useRef(0);
      const fittedRef = React.useRef(false);

      const turnNodes = React.useMemo(function () {
        return buildTurnTree(versions, sessionId);
      }, [versions, sessionId]);

      const layoutKey = turnNodes.map(function (n) {
        return n.id + ':' + (n.parentId || '') + ':' + (n.onCurrentPath ? 1 : 0);
      }).join('|');
      const layout = React.useMemo(function () { return layoutTurnTree(turnNodes); }, [layoutKey]);
      layoutRef.current = layout;

      function applyView() {
        const el = worldRef.current;
        const view = viewRef.current;
        if (el) el.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.scale + ')';
      }

      function renderFrame() {
        springs.current.forEach(function (s, id) {
          const el = cardEls.current.get(id);
          if (el) el.style.transform = 'translate(' + (s.x - CARD_W / 2) + 'px,' + s.y + 'px)';
        });
        const lay = layoutRef.current;
        if (!lay) return;
        for (let i = 0; i < lay.edges.length; i++) {
          const e = lay.edges[i];
          const el = edgeEls.current.get(e.from + '>' + e.to);
          const a = springs.current.get(e.from);
          const b = springs.current.get(e.to);
          if (!el || !a || !b) continue;
          const fromEl = cardEls.current.get(e.from);
          const h = fromEl ? fromEl.offsetHeight : 58;
          el.setAttribute('d', edgePath(a.x, a.y + h, b.x, b.y));
        }
      }

      function kick() {
        if (rafRef.current) return;
        let last = 0;
        const step = function (now) {
          rafRef.current = 0;
          const dt = last === 0 ? 1 / 60 : Math.min(0.05, (now - last) / 1000);
          last = now;
          let alive = false;
          springs.current.forEach(function (s, id) {
            const d = dragRef.current;
            if (d && d.kind === 'node' && d.id === id) { alive = true; return; }
            const k = 190, c = 24;
            s.vx += ((s.tx - s.x) * k - s.vx * c) * dt;
            s.vy += ((s.ty - s.y) * k - s.vy * c) * dt;
            s.x += s.vx * dt;
            s.y += s.vy * dt;
            if (Math.abs(s.vx) + Math.abs(s.vy) + Math.abs(s.tx - s.x) + Math.abs(s.ty - s.y) > 0.5) alive = true;
            else { s.x = s.tx; s.y = s.ty; s.vx = 0; s.vy = 0; }
          });
          renderFrame();
          if (alive) rafRef.current = requestAnimationFrame(step);
        };
        rafRef.current = requestAnimationFrame(step);
      }

      function fitView() {
        const el = graphRef.current;
        const lay = layoutRef.current;
        if (!el || !lay) return;
        let lo = Infinity, hi = -Infinity, bot = 100;
        lay.pos.forEach(function (p) {
          lo = Math.min(lo, p.x - CARD_W / 2);
          hi = Math.max(hi, p.x + CARD_W / 2);
          bot = Math.max(bot, p.y + 90);
        });
        if (lo === Infinity) { lo = 0; hi = CARD_W; }
        const w = el.clientWidth || 600;
        const h = el.clientHeight || 400;
        const scale = Math.min(1, (w - 70) / Math.max(1, hi - lo), (h - 70) / bot);
        viewRef.current = {
          x: (w - (hi - lo) * scale) / 2 - lo * scale,
          y: Math.max(30, (h - bot * scale) / 2),
          scale: scale,
        };
        applyView();
      }

      // Retarget springs on every layout change; new cards are born at their
      // parent's position so they visibly grow out of it.
      React.useEffect(function () {
        const lay = layout;
        const alive = new Set();
        lay.pos.forEach(function (p, id) {
          alive.add(id);
          let s = springs.current.get(id);
          if (!s) {
            const n = lay.byId.get(id);
            const pp = n && n.parentId ? lay.pos.get(n.parentId) : null;
            const born = pp || p;
            springs.current.set(id, { x: born.x, y: born.y, vx: 0, vy: 0, tx: p.x, ty: p.y });
          } else {
            s.tx = p.x;
            s.ty = p.y;
          }
        });
        springs.current.forEach(function (_, id) { if (!alive.has(id)) springs.current.delete(id); });
        if (!fittedRef.current && lay.pos.size > 0) {
          fittedRef.current = true;
          fitView();
        }
        applyView();
        kick();
        return function () {
          if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0; }
        };
      }, [layout]);

      // Wheel zoom around the pointer (non-passive so we may preventDefault).
      React.useEffect(function () {
        const el = graphRef.current;
        if (!el) return undefined;
        const onWheel = function (ev) {
          ev.preventDefault();
          const view = viewRef.current;
          const rect = el.getBoundingClientRect();
          const mx = ev.clientX - rect.left;
          const my = ev.clientY - rect.top;
          const next = Math.min(1.8, Math.max(0.3, view.scale * Math.exp(-ev.deltaY * 0.0013)));
          const f = next / view.scale;
          view.x = mx - (mx - view.x) * f;
          view.y = my - (my - view.y) * f;
          view.scale = next;
          applyView();
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        return function () { el.removeEventListener('wheel', onWheel); };
      }, []);

      function openVersion(id) {
        const lay = layoutRef.current;
        const node = lay && lay.byId.get(id);
        if (!node || node.deleted || !sessions) return;
        const v = versions.find(function (item) { return item.sessionId === node.sessionId; });
        if (!v) return;
        openChosenVersion(navigation, versions, v);
        showChat();
        if (typeof node.turn === 'number' && node.turn > 0) flashTurn(node.sessionId, node.turn, 45);
      }

      function onPointerDown(ev) {
        if (ev.button !== 0) return;
        const cardEl = ev.target.closest ? ev.target.closest('.mtx-card') : null;
        if (ev.target.closest && ev.target.closest('.mtx-tool,.mtx-link')) return;
        if (cardEl) {
          const id = cardEl.getAttribute('data-id');
          const s = springs.current.get(id);
          if (!s) return;
          dragRef.current = { kind: 'node', id: id, moved: false, sx: ev.clientX, sy: ev.clientY, ox: s.x, oy: s.y, el: cardEl };
        } else {
          const view = viewRef.current;
          dragRef.current = { kind: 'pan', moved: false, sx: ev.clientX, sy: ev.clientY, ox: view.x, oy: view.y };
          graphRef.current.setAttribute('data-panning', '');
        }
        try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (e) {}
      }

      function onPointerMove(ev) {
        const d = dragRef.current;
        if (!d) return;
        const dx = ev.clientX - d.sx;
        const dy = ev.clientY - d.sy;
        if (!d.moved && Math.abs(dx) + Math.abs(dy) > 5) {
          d.moved = true;
          if (d.kind === 'node') d.el.setAttribute('data-dragging', '');
        }
        if (!d.moved) return;
        if (d.kind === 'pan') {
          viewRef.current.x = d.ox + dx;
          viewRef.current.y = d.oy + dy;
          applyView();
        } else {
          const s = springs.current.get(d.id);
          const sc = viewRef.current.scale;
          if (s) { s.x = d.ox + dx / sc; s.y = d.oy + dy / sc; s.vx = 0; s.vy = 0; renderFrame(); }
        }
      }

      function onPointerUp() {
        const d = dragRef.current;
        dragRef.current = null;
        if (graphRef.current) graphRef.current.removeAttribute('data-panning');
        if (!d) return;
        if (d.kind === 'node') {
          d.el.removeAttribute('data-dragging');
          if (d.moved) kick();
          else openVersion(d.id);
        }
      }

      function cardTitle(n) {
        if (n.deleted) return t('deletedVersion');
        if (n.isRoot) return t('original');
        if (n.operation === 'edit') return t('edited', { turn: n.turn });
        if (n.operation === 'retry') return t('retried', { turn: n.turn });
        return t('turn', { turn: n.turn });
      }

      return React.createElement('div', {
        className: 'mtx-graph',
        ref: graphRef,
        onPointerDown: onPointerDown,
        onPointerMove: onPointerMove,
        onPointerUp: onPointerUp,
        onPointerCancel: onPointerUp,
      },
        React.createElement('div', { className: 'mtx-world', ref: worldRef },
          React.createElement('svg', { className: 'mtx-edges' },
            layout.edges.map(function (e) {
              const key = e.from + '>' + e.to;
              const a = springs.current.get(e.from) || layout.pos.get(e.from);
              const b = springs.current.get(e.to) || layout.pos.get(e.to);
              return React.createElement('path', {
                key: key,
                className: 'mtx-edge',
                'data-path': e.onPath || undefined,
                d: a && b ? edgePath(a.x, a.y + 58, b.x, b.y) : undefined,
                ref: function (el) { if (el) edgeEls.current.set(key, el); else edgeEls.current.delete(key); },
              });
            })
          ),
          layout.nodes.map(function (n) {
            const s = springs.current.get(n.id) || layout.pos.get(n.id) || { x: 0, y: 0 };
            const summary = titles[n.sessionId];
            const sub = (n.archived ? t('archivedTag') + ' · ' : '')
              + (n.text ? '“' + clip(n.text, 44) + '” · ' : '')
              + (n.images ? t('imageTurn', { count: n.images }) + ' · ' : '')
              + (n.isRoot && !n.text && summary && summary.displayTitle ? clip(summary.displayTitle, 24) + ' · ' : '')
              + timeLabel(n.time);
            return React.createElement('div', {
              key: n.id,
              className: 'mtx-card',
              'data-id': n.id,
              'data-current': n.current || undefined,
              'data-path': n.onCurrentPath || undefined,
              'data-deleted': n.deleted || undefined,
              'data-archived': n.archived || undefined,
              style: { transform: 'translate(' + (s.x - CARD_W / 2) + 'px,' + s.y + 'px)' },
              ref: function (el) { if (el) cardEls.current.set(n.id, el); else cardEls.current.delete(n.id); },
            },
              React.createElement('span', { className: 'mtx-card-icon' },
                n.deleted ? '∅' : n.isRoot ? '●' : (n.operation === 'retry' ? '↻' : (n.operation === 'edit' ? '✎' : '💬'))),
              React.createElement('span', { className: 'mtx-card-main' },
                React.createElement('span', { className: 'mtx-card-title' }, cardTitle(n)),
                React.createElement('span', { className: 'mtx-card-sub' }, sub)
              )
            );
          })
        ),
        React.createElement('div', { className: 'mtx-graph-tools' },
          React.createElement('button', {
            type: 'button', className: 'mtx-tool', title: t('fit'),
            onClick: function () { fitView(); },
          }, '⌖'),
          React.createElement('button', {
            type: 'button', className: 'mtx-tool', title: t('refresh'),
            onClick: function () { treeStore.load(sessionId); },
          }, '↻')
        ),
        tree && tree.error ? React.createElement('div', { className: 'mtx-error' }, tree.error) : null,
        turnNodes.length <= 1 ? React.createElement('div', { className: 'mtx-empty' }, t('empty')) : null,
        React.createElement('a', {
          className: 'mtx-link',
          href: 'https://github.com/SpookySandwich/dsh-plugin-message-edit',
          target: '_blank', rel: 'noreferrer',
        }, 'GitHub ↗')
      );
    }

    // Settings: pick the edit-interface style, with a live preview that
    // renders in the currently-selected look.
    function Toggle(props) {
      return React.createElement(React.Fragment, null,
        React.createElement('div', { className: 'mtx-set-row' },
          React.createElement('span', { className: 'mtx-set-label' }, props.label),
          React.createElement('input', {
            type: 'checkbox', checked: props.checked, onChange: props.onChange, 'aria-label': props.label,
          })
        ),
        React.createElement('div', { className: 'mtx-set-hint' }, props.hint)
      );
    }

    function StyleSettings() {
      const style = useStyle();
      const prefs = usePrefs();
      return React.createElement('div', { className: 'mtx-set' },
        React.createElement('div', { className: 'mtx-set-row' },
          React.createElement('span', { className: 'mtx-set-label' }, t('styleLabel')),
          React.createElement('select', {
            className: 'mtx-select', value: style,
            onChange: function (e) { styleStore.set(e.target.value); },
          },
            STYLES.map(function (s) {
              return React.createElement('option', { key: s, value: s }, t('style_' + s));
            })
          )
        ),
        React.createElement('div', { className: 'mtx-set-hint' }, t('styleDesc_' + style)),
        React.createElement(Toggle, {
          label: t('foldSidebarLabel'),
          hint: t('foldSidebarHint'),
          checked: prefs.foldSidebar,
          onChange: function (e) { prefsStore.set({ foldSidebar: e.target.checked }); },
        }),
        React.createElement('div', { className: 'mtx-set-row' },
          React.createElement('span', { className: 'mtx-set-label' }, t('openVersionLabel')),
          React.createElement('select', {
            className: 'mtx-select', value: prefs.openVersion, 'aria-label': t('openVersionLabel'),
            onChange: function (e) { prefsStore.set({ openVersion: e.target.value }); },
          },
            OPEN_VERSIONS.map(function (mode) {
              return React.createElement('option', { key: mode, value: mode }, t('openVersion_' + mode));
            })
          )
        ),
        React.createElement('div', { className: 'mtx-set-hint' }, t('openVersionHint_' + prefs.openVersion)),
        React.createElement(Toggle, {
          label: t('stopOnEditLabel'),
          hint: t('stopOnEditHint'),
          checked: prefs.stopOnEdit,
          onChange: function (e) { prefsStore.set({ stopOnEdit: e.target.checked }); },
        }),
        React.createElement('div', { className: 'mtx-preview' },
          React.createElement('div', { className: 'mtx-row' },
            React.createElement('div', { className: 'mtx-line' },
              React.createElement('div', { className: 'mtx-bubble' }, t('previewUser'))
            ),
            React.createElement('div', { className: 'mtx-actions' },
              React.createElement('div', { className: 'mtx-ring' },
                React.createElement('button', { type: 'button', disabled: true }, '‹'),
                React.createElement('span', null, '2/3'),
                React.createElement('button', { type: 'button', disabled: true }, '›')
              ),
              React.createElement('span', { className: 'mtx-act', 'data-act': 'retry' }, RetryIcon()),
              React.createElement('span', { className: 'mtx-act', 'data-act': 'edit' }, PencilIcon()),
              React.createElement('span', { className: 'mtx-act', 'data-act': 'copy' }, CopyIcon())
            )
          ),
          React.createElement('div', { className: 'mtx-editor' },
            React.createElement('div', { className: 'mtx-textarea' }, t('previewUser')),
            React.createElement('div', { className: 'mtx-editor-actions' },
              React.createElement('span', { className: 'mtx-btn' }, t('cancel')),
              React.createElement('span', { className: 'mtx-btn', 'data-primary': '' }, t('send'))
            )
          ),
          React.createElement('div', { className: 'mtx-editor-outside' },
            React.createElement('span', { className: 'mtx-btn' }, t('cancel')),
            React.createElement('span', { className: 'mtx-btn', 'data-primary': '' }, t('save'))
          )
        ),
        React.createElement('a', {
          className: 'mtx-set-link',
          href: 'https://github.com/SpookySandwich/dsh-plugin-message-edit',
          target: '_blank', rel: 'noreferrer',
        }, 'GitHub ↗')
      );
    }

    slots.inject('settings.section', function () {
      return slots.register(
        { name: 'settings.section', id: 'message-tree', order: 210, label: function () { return t('nav'); } },
        StyleSettings
      );
    });

    // Shadow only the plain user bubble; steering and context rows keep the
    // host renderer. A collision with another user-bubble plugin degrades to
    // "they win" rather than failing this plugin's other registrations.
    slots.inject('conversation.chat.node', function () {
      try {
        return slots.register(
          { name: 'conversation.chat.node', key: 'user', priority: -1 },
          UserMessageView
        );
      } catch (e) {
        console.warn('[dsh-plugin-message-edit] Failed to register the user-message view; editing is unavailable.', e);
        return function () {};
      }
    });

    slots.inject('conversation.view', function () {
      return slots.register(
        {
          name: 'conversation.view',
          id: 'message-tree',
          order: VIEW_ORDER,
          label: function () { return t('view'); },
          inject: function (sessionId) { return { sessionId: sessionId }; },
        },
        VersionsView
      );
    });
  }
};
