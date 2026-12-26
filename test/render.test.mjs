import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/* A hook-shaped React stand-in: renders run as plain calls, effects are
   collected and run on demand. Enough to walk every render path and catch
   reference errors that `node --check` cannot see. */
function fakeReact() {
  const effects = [];
  return {
    effects,
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useRef: (current) => ({ current }),
      useMemo: (factory) => factory(),
      useCallback: (callback) => callback,
      useEffect: (effect) => { effects.push(effect); },
    },
  };
}

/* A stand-in whose hooks survive re-renders, for paths that need state or a
   commit order: the board is the only component with hooks, so one cursor
   over the expanded tree is enough. `render` expands the tree, attaches refs
   through `hostFor(element)`, then flushes effects like a commit; `unmount`
   runs what is left to clean up. */
function statefulReact() {
  const cells = [];
  const queue = [];
  let cursor = 0;
  const same = (left, right) => !!left && !!right && left.length === right.length
    && left.every((value, index) => Object.is(value, right[index]));
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = { value: typeof initial === 'function' ? initial() : initial };
      const cell = cells[index];
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useRef(current) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = { current };
      return cells[index];
    },
    useMemo(factory, deps) {
      const index = cursor++;
      const cell = cells[index];
      if (cell && same(cell.deps, deps)) return cell.value;
      cells[index] = { deps, value: factory() };
      return cells[index].value;
    },
    useCallback(callback, deps) {
      return React.useMemo(() => callback, deps);
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const cell = cells[index];
      if (cell && deps && same(cell.deps, deps)) return;
      const next = { deps, cleanup: cell ? cell.cleanup : undefined };
      cells[index] = next;
      queue.push(() => {
        if (typeof next.cleanup === 'function') next.cleanup();
        next.cleanup = effect();
      });
    },
  };
  const expand = (node, hostFor) => {
    if (Array.isArray(node)) return node.map((child) => expand(child, hostFor));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return expand(node.type(node.props), hostFor);
    const element = { type: node.type, props: { ...node.props, children: expand(node.props.children, hostFor) } };
    if (node.props.ref && typeof node.props.ref === 'object') node.props.ref.current = hostFor(element);
    return element;
  };
  return {
    React,
    effects: [],
    render(element, hostFor = () => null) {
      cursor = 0;
      const tree = expand(element, hostFor);
      while (queue.length) queue.shift()();
      return tree;
    },
    unmount() {
      cells.forEach((cell) => {
        if (cell && typeof cell.cleanup === 'function') cell.cleanup();
      });
      cells.length = 0;
    },
  };
}

/* The host DOM bits the board and watcher touch outside their own tree. */
function fakeDocument({ columnWidth = 0, visibilityState = 'visible' } = {}) {
  const listeners = [];
  return {
    listeners,
    visibilityState,
    head: { appendChild: () => {} },
    createElement: () => ({ setAttribute: () => {}, remove: () => {} }),
    querySelector: (selector) => (selector === '[data-rightbar-col]'
      ? { getBoundingClientRect: () => ({ width: columnWidth }) }
      : null),
    addEventListener: (type, listener) => { listeners.push({ type, listener }); },
    removeEventListener: (type, listener) => {
      const index = listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
      if (index >= 0) listeners.splice(index, 1);
    },
  };
}

async function withDocument(document, run) {
  const previous = globalThis.document;
  globalThis.document = document;
  try {
    await run();
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

function boot(pulledValues, { tabs = [], teamControl = true, teamControlResult = { ok: true }, react } = {}) {
  const { React, effects } = react || fakeReact();
  let definition;
  const storage = new Map();
  const window = {
    __ModuleLoader__: { load(value) { definition = value; } },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: (key) => { storage.delete(key); },
    },
  };
  new Function('window', SOURCE)(window);
  const plugin = definition.factory((id) => {
    if (id === 'react') return React;
    throw new Error(`unexpected require: ${id}`);
  });

  const slots = {};
  const opened = [];
  const closed = [];
  const teamCalls = [];
  const disposers = [];
  const layoutCalls = [];
  const registered = {};
  const ctx = {
    locale: {
      bind: () => (key) => key,
      register: (namespace, dictionaries) => {
        registered[namespace] = dictionaries;
        return () => {};
      },
    },
    effect: (setup) => { disposers.push(setup()); },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: {
      registerCloseHandler: () => () => {},
      openTabs: { getSnapshot: () => tabs.slice() },
      tabsIn: () => tabs,
      openTabIn: (sessionId, kind) => opened.push([sessionId, kind]),
      closeIn: (sessionId, tabId) => {
        closed.push(tabId);
        const index = tabs.findIndex((tab) => tab && tab.id === tabId);
        if (index >= 0) tabs.splice(index, 1);
      },
    },
    layout: {
      openRightbar: () => { layoutCalls.push('open'); },
      closeRightbar: () => { layoutCalls.push('close'); },
    },
    slots: {
      inject: (name, register) => register(),
      register: (options, component) => {
        slots[options.name] = component;
        return () => {};
      },
    },
    remote: {
      session: {
        projections: async () => ({
          ok: true,
          value: { values: typeof pulledValues === 'function' ? pulledValues() : pulledValues },
        }),
      },
    },
    inject: (deps, callback) => {
      if (!teamControl) return;
      callback({
        remote: {
          agentTeams: {
            setEnabled: async (sessionId, enabled) => {
              teamCalls.push([sessionId, enabled]);
              return typeof teamControlResult === 'function'
                ? teamControlResult(sessionId, enabled)
                : teamControlResult;
            },
          },
        },
        effect: () => () => {},
      });
    },
  };
  plugin.apply(ctx);
  return { plugin, slots, effects, opened, closed, teamCalls, tabs, storage, disposers, window, layoutCalls, registered };
}

function sessionProps(team, { running = false, sessionId = 'S-lead' } = {}) {
  const listState = {
    byId: { [sessionId]: { origin: 'user', running } },
    projectionsBySession: { [sessionId]: { values: { agentTeam: team } } },
  };
  return {
    sessionId,
    t: (key) => key,
    useProjection: (key) => (key === 'agentTeam' ? team : undefined),
    useSession: (select) => select({ subagent: null, running }),
    useSessions: (select) => select(listState),
    useSessionStatus: (select) => select(new Map([['S-b', { running: true }]])),
    useTabInfo: () => ({ tab: { actions: { bindCommands: () => () => {} } } }),
  };
}

/* Expand function elements depth-first, the way React would render them. */
function renderTree(node, visit) {
  if (Array.isArray(node)) {
    node.forEach((child) => renderTree(child, visit));
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'function') {
    renderTree(node.type(node.props), visit);
    return;
  }
  visit(node);
  renderTree(node.props.children, visit);
}

function findByClass(node, name) {
  let found = null;
  renderTree(node, (element) => {
    if (found) return;
    const className = element.props && element.props.className;
    if (typeof className === 'string' && className.split(' ').includes(name)) found = element;
  });
  return found;
}

function textOf(node) {
  const parts = [];
  renderTree(node, (element) => {
    element.props.children.flat(Infinity).forEach((child) => {
      if (typeof child === 'string' || typeof child === 'number') parts.push(String(child));
    });
  });
  return parts.join(' ');
}

const rcTeam = {
  enabled: true,
  tasks: [
    { id: 'task-1', revision: 3, subject: 'Alpha', description: 'one', status: 'completed', blockedBy: [], writeScopes: ['src/a'], ownerId: 'S-lead', ownerName: 'lead', ready: true, writeScopeWarnings: [] },
    { id: 'task-2', revision: 2, subject: 'Beta', description: '', status: 'in_progress', blockedBy: ['task-1'], writeScopes: [], ownerId: 'S-b', ownerName: 'bob', ready: true, writeScopeWarnings: ['write scopes overlap with task-3'] },
    { id: 'task-3', revision: 1, subject: 'Gamma', description: '', status: 'pending', blockedBy: ['task-2'], writeScopes: [], ready: false, writeScopeWarnings: [] },
  ],
};

const alphaTeam = {
  members: [
    { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' },
    { id: 'S-b', name: 'bob', role: 'teammate', phase: 'active' },
  ],
  tasks: rcTeam.tasks.map(({ ownerId, ...task }) => task),
};

for (const [label, team] of [['rc.3', rcTeam], ['alpha.4', alphaTeam]]) {
  test(`board and tab chip render the ${label} shape`, () => {
    const { slots } = boot({ agentTeam: team });
    const props = sessionProps(team);

    const chip = slots['sidebar.right.pane.tab.title'](props);
    assert.match(textOf(chip), /1\/3/);

    const board = slots['sidebar.right.pane.tab'](props);
    const text = textOf(board);
    for (const subject of ['Alpha', 'Beta', 'Gamma']) assert.ok(text.includes(subject), subject);
    assert.ok(text.includes('card.lead'), 'the Lead is named through the dictionary');
    assert.ok(!/\blead\b/.test(text.replace(/card\.lead/g, '')), 'never the raw "lead"');
  });
}

test('tab chip follows a pull that the projection never delivered', () => {
  const { plugin, slots } = boot({});
  const stale = { ...rcTeam, tasks: rcTeam.tasks.slice(0, 1) };
  const props = sessionProps(stale);
  assert.match(textOf(slots['sidebar.right.pane.tab.title'](props)), /1\/1/);
  plugin.__internals.storeFallbackTeam('S-lead', rcTeam);
  assert.match(textOf(slots['sidebar.right.pane.tab.title'](props)), /1\/3/);
});

test('board stays empty for a host without tasks', () => {
  const { slots } = boot({ agentTeam: { members: [], tasks: [] } });
  const props = sessionProps({ members: [{ id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' }], tasks: [] });
  const board = slots['sidebar.right.pane.tab'](props);
  let rendered = false;
  renderTree(board, () => { rendered = true; });
  assert.equal(rendered, false);
});

test('watcher pulls, stores the value, and asks to open the board', async () => {
  const stale = { ...rcTeam, tasks: rcTeam.tasks.slice(0, 1) };
  const { plugin, slots, effects, opened } = boot({ agentTeam: rcTeam });
  const props = sessionProps(stale, { running: true });
  slots['conversation.session.header.actions'](props);

  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  await new Promise((resolve) => setImmediate(resolve));
  try {
    const { readFallbackTeam, unsupportedSessions } = plugin.__internals;
    assert.equal(readFallbackTeam('S-lead').tasks.length, 3);
    assert.ok(!unsupportedSessions.has('S-lead'));
    assert.deepEqual(opened[0], ['S-lead', 'dsh-team-kanban.board']);
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('an idle session probes once and opens a board created in its last turn', async () => {
  /* No frame ever reaches the client on rc.3, so a turn that creates its first
     task just before it ends leaves the watcher with a stale empty value. The
     idle probe is what makes that case visible at all. */
  const { plugin, slots, effects, opened } = boot({ agentTeam: rcTeam });
  const props = sessionProps(undefined, { running: false });
  slots['conversation.session.header.actions'](props);

  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  await new Promise((resolve) => setTimeout(resolve, 20));
  try {
    assert.equal(plugin.__internals.readFallbackTeam('S-lead').tasks.length, 3);

    const before = effects.length;
    slots['conversation.session.header.actions'](props);
    const late = effects.slice(before).map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    try {
      assert.deepEqual(opened[0], ['S-lead', 'dsh-team-kanban.board']);
    } finally {
      late.forEach((cleanup) => cleanup());
    }
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('both dictionaries carry the same keys and tell a stalled task from an idle teammate', () => {
  const { registered } = boot({ agentTeam: rcTeam });
  const { zh, en } = registered.teamKanban;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const [lang, dict] of [['zh', zh], ['en', en]]) {
    assert.notEqual(dict['card.stalled'], dict['card.idle'], `${lang}: the stall chip must not read like a teammate state`);
  }
});

test('apply leaves a diagnostic record that needs no DevTools', () => {
  const { storage } = boot({ agentTeam: rcTeam });
  const record = JSON.parse(storage.get('team-kanban:diag.v1'));
  assert.match(record.rev, /^\d+\.\d+\.\d+$/);
  assert.equal(record.phase, 'registered');
  assert.equal(record.kind, 'dsh-team-kanban.board');
});

test('the board renders one team switch in the header', () => {
  const { slots } = boot({ agentTeam: rcTeam });
  const board = slots['sidebar.right.pane.tab'](sessionProps(rcTeam));
  const head = findByClass(board, 'tkb-head');
  assert.ok(head, 'the board renders .tkb-head');
  const button = findByClass(head, 'tkb-team__btn');
  assert.ok(button, 'the team control sits inside .tkb-head');
  assert.equal(button.props['aria-label'], 'team.disable');
  assert.equal(button.props['aria-haspopup'], 'dialog');
});

test('cards surface downstream bottleneck counts, write-scope conflict icons, and smooth grid drawers', () => {
  const { slots } = boot({ agentTeam: rcTeam });
  const board = slots['sidebar.right.pane.tab'](sessionProps(rcTeam));
  const unlocks = findByClass(board, 'tkb-unlocks');
  assert.ok(unlocks, 'task-2 blocks task-3 so its card surfaces .tkb-unlocks');
  assert.equal(textOf(unlocks).trim(), '1');
  const conflict = findByClass(board, 'tkb-conflict');
  assert.ok(conflict, 'task-2 has writeScopeWarnings so its card surfaces .tkb-conflict');
  const drawer = findByClass(board, 'tkb-card__detail');
  assert.ok(drawer, 'collapsed cards keep .tkb-card__detail mounted for 0fr -> 1fr grid animation');
  assert.equal(drawer.props['aria-hidden'], 'true');
  assert.ok(findByClass(drawer, 'tkb-card__detail-clip'), 'drawer wraps content in .tkb-card__detail-clip');
});

test('header renders odometer score wheel, mates wrapper, and critical bottleneck marker', () => {
  const criticalTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 2, subject: 'Core', description: '', status: 'in_progress', blockedBy: [], writeScopes: [], ownerId: 'S-b', ownerName: 'bob', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 1, subject: 'Sub A', description: '', status: 'pending', blockedBy: ['task-1'], writeScopes: [], ready: false, writeScopeWarnings: [] },
      { id: 'task-3', revision: 1, subject: 'Sub B', description: '', status: 'pending', blockedBy: ['task-1'], writeScopes: [], ready: false, writeScopeWarnings: [] },
    ],
  };
  const { slots } = boot({ agentTeam: criticalTeam });
  const board = slots['sidebar.right.pane.tab'](sessionProps(criticalTeam));
  assert.ok(findByClass(board, 'tkb-odo'), 'score renders vertical odometer wheel');
  assert.ok(findByClass(board, 'tkb-mates-wrap'), 'teammates strip is wrapped for overflow fade and +N pill');
  const unlocks = findByClass(board, 'tkb-unlocks');
  assert.ok(unlocks && unlocks.props['data-critical'] === '', 'blocking >=2 downstream tasks sets data-critical');
});

test('odometer wheels keep their identity by place value across a digit carry', () => {
  const wheelKeys = (completed) => {
    const team = {
      enabled: true,
      tasks: Array.from({ length: completed }, (_, index) => ({
        id: `task-${index + 1}`, revision: 1, subject: `T${index + 1}`, description: '', status: 'completed',
        blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [],
      })),
    };
    const { slots } = boot({ agentTeam: team });
    const keys = [];
    renderTree(slots['sidebar.right.pane.tab'](sessionProps(team)), (element) => {
      if (element.props.className === 'tkb-odo') keys.push(element.props.key);
    });
    return keys;
  };
  assert.deepEqual(wheelKeys(9), [0]);
  assert.deepEqual(wheelKeys(10), [1, 0], 'the ones wheel stays the ones wheel when the tens wheel appears');
});

test('card motion starts where cards were right before the change, not at the last change', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await withDocument(fakeDocument(), async () => {
    /* A DOM double: card rects come from `layout`; `commitLayout`, when set,
       replaces it the moment React attaches the root ref, i.e. at commit. */
    let layout = new Map([
      ['task-3', { y: 100, status: 'pending' }],
      ['task-2', { y: 300, status: 'in_progress' }],
      ['task-1', { y: 500, status: 'completed' }],
    ]);
    let commitLayout = null;
    const moved = [];
    const flown = [];
    const card = (id) => ({
      style: {},
      classList: { add: () => {}, remove: () => {} },
      getAttribute: (name) => (name === 'data-task-id' ? id : (name === 'data-status' ? layout.get(id).status : null)),
      closest: () => ({ hasAttribute: () => false }),
      getBoundingClientRect: () => {
        const { y } = layout.get(id);
        return { left: 10, top: y, right: 390, bottom: y + 60, width: 380, height: 60 };
      },
      animate: () => {
        moved.push(id);
        return { finished: new Promise(() => {}), cancel: () => {} };
      },
      cloneNode: () => ({
        style: {},
        removeAttribute: () => {},
        setAttribute: () => {},
        animate: () => {
          flown.push(id);
          return { finished: new Promise(() => {}), cancel: () => {} };
        },
      }),
    });
    const root = {
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 900, width: 400, height: 900 }),
      querySelectorAll: (selector) => (selector === '.tkb-card' ? Array.from(layout.keys(), card) : []),
    };
    const flights = { appendChild: () => {}, replaceChildren: () => {} };
    const hostFor = (element) => {
      if (element.props.className === 'tkb-root') {
        if (commitLayout) {
          layout = commitLayout;
          commitLayout = null;
        }
        return root;
      }
      if (element.props.className === 'tkb-flights') return flights;
      return null;
    };

    const react = statefulReact();
    const { slots } = boot({ agentTeam: rcTeam }, { react });
    let team = rcTeam;
    const render = () => react.render(slots['sidebar.right.pane.tab'](sessionProps(team)), hostFor);
    try {
      render();
      assert.deepEqual([moved, flown], [[], []], 'nothing moves on mount');

      /* Something outside the task data moves every card down by 80px: an
         expanded card above them, the failure banner, the catch-up pill. */
      layout = new Map(Array.from(layout, ([id, rect]) => [id, { ...rect, y: rect.y + 80 }]));
      render();

      team = { ...rcTeam, tasks: rcTeam.tasks.map((task) => (task.id === 'task-2' ? { ...task, status: 'completed', revision: 5 } : task)) };
      commitLayout = new Map([
        ['task-3', { y: 180, status: 'pending' }],
        ['task-2', { y: 560, status: 'completed' }],
        ['task-1', { y: 620, status: 'completed' }],
      ]);
      render();

      assert.deepEqual(flown, ['task-2'], 'the card that changed lane flies');
      assert.ok(!moved.includes('task-3'), `task-3 never moved on screen and must stay put, moved: ${moved.join(',')}`);
      assert.ok(moved.includes('task-1'), 'a card that was really pushed down still slides');
    } finally {
      react.unmount();
    }
  });
});

test('board renders interactive scope chips, conflict steer nudge, and all-done debrief strip', () => {
  const { slots } = boot({ agentTeam: rcTeam });
  const partialBoard = slots['sidebar.right.pane.tab'](sessionProps(rcTeam));
  const scopeBtn = findByClass(partialBoard, 'tkb-scope');
  assert.ok(scopeBtn && scopeBtn.type === 'button', 'writeScopes render as copyable buttons');
  const nudgeBtn = findByClass(partialBoard, 'tkb-nudge__btn');
  assert.ok(nudgeBtn, 'conflicting task drawer surfaces contextual steer prompt button');
  const closedDebrief = findByClass(partialBoard, 'tkb-debrief');
  assert.ok(closedDebrief && closedDebrief.props['data-open'] === undefined, 'debrief stays collapsed before allDone');

  const doneTeam = {
    enabled: true,
    tasks: rcTeam.tasks.map((task) => ({ ...task, status: 'completed', writeScopeWarnings: [] })),
  };
  const doneBoard = slots['sidebar.right.pane.tab'](sessionProps(doneTeam));
  const openDebrief = findByClass(doneBoard, 'tkb-debrief');
  assert.ok(openDebrief && openDebrief.props['data-open'] === '', 'debrief opens automatically when all tasks complete');
  assert.ok(findByClass(openDebrief, 'tkb-debrief__btn'), 'debrief exposes constellation replay and markdown copy buttons');
});

test('pending lane renders blocked cards even when ready count is zero without an orphan divider', () => {
  const { slots } = boot({ agentTeam: rcTeam });
  const board = slots['sidebar.right.pane.tab'](sessionProps(rcTeam));
  const lanes = [];
  renderTree(board, (el) => {
    if (el.props && el.props.className === 'tkb-lane') lanes.push(el);
  });
  const pendingLane = lanes[0];
  let blockedCard = null;
  renderTree(pendingLane, (el) => {
    if (el.props && el.props['data-task-id'] === 'task-3') blockedCard = el;
  });
  assert.ok(blockedCard, 'blocked-only pending lane must render its blocked card');
  assert.equal(findByClass(pendingLane, 'tkb-divider'), null, 'no chain divider when ready list is empty');
});

test('failed and colliding teammates expose phase markers and disambiguated monograms', () => {
  const rosterTeam = {
    members: [
      { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' },
      { id: 'S-1', name: 'worker-1', role: 'teammate', phase: 'active' },
      { id: 'S-2', name: 'worker-2', role: 'teammate', phase: 'failed', error: 'crash' },
    ],
    tasks: [
      { id: 'task-1', revision: 1, subject: 'Work', description: '', status: 'in_progress', blockedBy: [], writeScopes: [], ownerName: 'worker-1', ready: true, writeScopeWarnings: [] },
    ],
  };
  const { slots } = boot({ agentTeam: rosterTeam });
  const board = slots['sidebar.right.pane.tab'](sessionProps(rosterTeam));
  const matesStrip = findByClass(board, 'tkb-mates');
  const stripText = textOf(matesStrip);
  assert.ok(stripText.includes('W1') && stripText.includes('W2'), 'colliding teammate initials disambiguate to W1 / W2');

  let failedBadge = null;
  let failedChip = null;
  renderTree(matesStrip, (el) => {
    if (el.props && el.props['data-phase'] === 'failed') failedBadge = el;
    if (el.props && typeof el.props['aria-label'] === 'string' && el.props['aria-label'].includes('crash')) failedChip = el;
  });
  assert.ok(failedBadge, 'failed teammate renders data-phase="failed"');
  assert.ok(failedChip, 'failed teammate surfaces error message in aria-label');
});

test('non-empty lanes expose accessible collapse controls while empty lanes stay inert', () => {
  const partialTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 1, subject: 'Only pending', description: '', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
    ],
  };
  const { slots } = boot({ agentTeam: partialTeam });
  const board = slots['sidebar.right.pane.tab'](sessionProps(partialTeam));
  const lanes = [];
  renderTree(board, (el) => {
    if (el.props && el.props.className === 'tkb-lane') lanes.push(el);
  });
  assert.equal(lanes.length, 3);
  const pendingHead = findByClass(lanes[0], 'tkb-lane__head');
  const activeHead = findByClass(lanes[1], 'tkb-lane__head');
  assert.equal(pendingHead.props.role, 'button');
  assert.ok(findByClass(pendingHead, 'tkb-lane__chev'));
  assert.equal(activeHead.props.role, undefined);
  assert.equal(findByClass(activeHead, 'tkb-lane__chev'), null);
});

test('the disable dialog stays open while its request is in flight and shows the failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const document = fakeDocument();
  await withDocument(document, async () => {
    let settle;
    const gate = new Promise((resolve) => { settle = resolve; });
    const react = statefulReact();
    const { slots } = boot({ agentTeam: rcTeam }, { react, teamControlResult: () => gate });
    const props = sessionProps(rcTeam);
    const render = () => react.render(slots['sidebar.right.pane.tab'](props));
    const event = (extra) => ({ stopPropagation: () => {}, preventDefault: () => {}, ...extra });
    try {
      let tree = render();
      findByClass(tree, 'tkb-team__btn').props.onClick(event());
      tree = render();
      findByClass(tree, 'tkb-team__danger').props.onClick(event());
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__danger').props.disabled, 'the request is in flight');

      findByClass(tree, 'tkb-team').props.onKeyDown(event({ key: 'Escape' }));
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__pop'), 'Escape leaves the dialog open');

      const outside = document.listeners.filter((entry) => entry.type === 'pointerdown');
      assert.equal(outside.length, 1, 'the open dialog listens for outside presses');
      outside.forEach((entry) => entry.listener({ target: {} }));
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__pop'), 'an outside press leaves the dialog open');

      findByClass(tree, 'tkb-team__btn').props.onClick(event());
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__pop'), 'the switch leaves the dialog open');

      settle({ ok: false, error: { message: 'permission denied' } });
      for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
      tree = render();
      const error = findByClass(tree, 'tkb-team__err');
      assert.ok(error, 'the failure is reported inside the dialog');
      assert.equal(textOf(error), 'team.failed');

      findByClass(tree, 'tkb-team').props.onKeyDown(event({ key: 'Escape' }));
      tree = render();
      assert.equal(findByClass(tree, 'tkb-team__pop'), null, 'once settled, Escape closes it again');
    } finally {
      react.unmount();
    }
  });
});

test('switching sessions unlocks the team button and ignores stale disable settlements', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const document = fakeDocument();
  await withDocument(document, async () => {
    let settleA;
    const gateA = new Promise((resolve) => { settleA = resolve; });
    const react = statefulReact();
    const { slots } = boot({ agentTeam: rcTeam }, {
      react,
      teamControlResult: (sid) => (sid === 'S-A' ? gateA : { ok: true }),
    });
    const event = (extra) => ({ stopPropagation: () => {}, preventDefault: () => {}, ...extra });
    let activeSid = 'S-A';
    const render = () => react.render(slots['sidebar.right.pane.tab'](sessionProps(rcTeam, { sessionId: activeSid })));
    try {
      let tree = render();
      findByClass(tree, 'tkb-team__btn').props.onClick(event());
      tree = render();
      findByClass(tree, 'tkb-team__danger').props.onClick(event());
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__danger').props.disabled, 'S-A request is in flight');

      // Switch to S-B while S-A disable request is still pending.
      activeSid = 'S-B';
      render();
      tree = render();
      assert.equal(findByClass(tree, 'tkb-team__pop'), null, 'S-B starts with dialog closed');
      findByClass(tree, 'tkb-team__btn').props.onClick(event());
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__pop'), 'S-B team button is unlocked immediately');
      assert.ok(!findByClass(tree, 'tkb-team__danger').props.disabled, 'S-B confirm is not stuck busy');

      // S-A fails late; S-B dialog must neither close nor show S-A error.
      settleA({ ok: false, error: { message: 'stale error from A' } });
      for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
      tree = render();
      assert.ok(findByClass(tree, 'tkb-team__pop'), 'S-B dialog remains open');
      assert.equal(findByClass(tree, 'tkb-team__err'), null, 'S-B must not show S-A error');
    } finally {
      react.unmount();
    }
  });
});

test('selection outside the card does not block expanding; selection inside the card still guards it', async () => {
  const react = statefulReact();
  const { slots, window } = boot({ agentTeam: rcTeam }, { react });
  const outsideNode = {};
  const insideNode = {};
  let activeAnchor = outsideNode;
  window.getSelection = () => ({ toString: () => 'selected text', anchorNode: activeAnchor });

  const cardEl = {
    getAttribute: (name) => (name === 'data-task-id' ? 'task-2' : null),
    contains: (node) => node === insideNode,
  };
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 680, height: 600 }),
    querySelectorAll: (selector) => (selector === '.tkb-card' ? [cardEl] : []),
  };
  const hostFor = (el) => (el.props.className === 'tkb-root' ? root : null);
  const props = sessionProps(rcTeam);
  const findCard = (tree, id) => {
    let hit = null;
    renderTree(tree, (el) => { if (!hit && el.props && el.props['data-task-id'] === id) hit = el; });
    return hit;
  };
  try {
    let tree = react.render(slots['sidebar.right.pane.tab'](props), hostFor);
    let card2 = findCard(tree, 'task-2');
    const hit2 = findByClass(card2, 'tkb-card__hit');
    assert.equal(hit2.props.title, undefined, 'collapsed hit does not mount unconditional native title');

    // Dynamic overflow check: only truncated collapsed titles attach a native title,
    // and leaving or clicking immediately clears it.
    let titleAttr = null;
    const makeHitEvent = (scrollHeight, clientHeight) => ({
      currentTarget: {
        parentElement: { querySelector: () => ({ scrollHeight, clientHeight }) },
        setAttribute: (k, v) => { if (k === 'title') titleAttr = v; },
        removeAttribute: (k) => { if (k === 'title') titleAttr = null; },
      },
    });
    hit2.props.onPointerEnter(makeHitEvent(36, 36));
    assert.equal(titleAttr, null, 'non-truncated title stays tooltip-free during lineage hover');
    hit2.props.onPointerEnter(makeHitEvent(64, 36));
    assert.equal(titleAttr, 'Beta', 'truncated collapsed title exposes full subject on hover');
    hit2.props.onPointerLeave(makeHitEvent(64, 36));
    assert.equal(titleAttr, null, 'leaving hit clears dynamic title');

    // Selection in chat pane (outside card) must not block expanding via hit or status badge.
    findByClass(card2, 'tkb-conflict').props.onClick();
    tree = react.render(slots['sidebar.right.pane.tab'](props), hostFor);
    card2 = findCard(tree, 'task-2');
    assert.equal(card2.props['data-expanded'], '', 'clicking status badge expands card despite external selection');
    findByClass(card2, 'tkb-card__hit').props.onPointerEnter(makeHitEvent(64, 36));
    assert.equal(titleAttr, null, 'expanded card never sets native title');

    // Selection inside the card itself prevents accidental collapse.
    activeAnchor = insideNode;
    findByClass(card2, 'tkb-card__hit').props.onClick({ currentTarget: {} });
    tree = react.render(slots['sidebar.right.pane.tab'](props), hostFor);
    assert.equal(findCard(tree, 'task-2').props['data-expanded'], '', 'selection inside card still prevents collapse');
  } finally {
    react.unmount();
  }
});

test('wide rightmost-column DAG wires bow inward so overflow:hidden never clips constellation replay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const doneTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 2, subject: 'One', description: '', status: 'completed', blockedBy: [], writeScopes: [], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 3, subject: 'Two', description: '', status: 'completed', blockedBy: ['task-1'], writeScopes: [], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
    ],
  };
  const laneBody = { getBoundingClientRect: () => ({ left: 454, top: 80, right: 676, bottom: 580, width: 222, height: 500 }) };
  const makeCard = (id, top) => ({
    parentElement: laneBody,
    getAttribute: (name) => (name === 'data-task-id' ? id : null),
    closest: () => ({ hasAttribute: () => false }),
    getBoundingClientRect: () => ({ left: 462, top, right: 672, bottom: top + 34, width: 210, height: 34 }),
  });
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 680, bottom: 600, width: 680, height: 600 }),
    querySelectorAll: (selector) => (selector === '.tkb-card' ? [makeCard('task-1', 100), makeCard('task-2', 160)] : []),
  };
  const hostFor = (el) => (el.props.className === 'tkb-root' ? root : null);
  const react = statefulReact();
  const { slots } = boot({ agentTeam: doneTeam }, { react });
  const props = sessionProps(doneTeam);
  try {
    let tree = react.render(slots['sidebar.right.pane.tab'](props), hostFor);
    const replayBtn = findByClass(findByClass(tree, 'tkb-debrief'), 'tkb-debrief__btn');
    replayBtn.props.onClick();
    t.mock.timers.tick(350);
    tree = react.render(slots['sidebar.right.pane.tab'](props), hostFor);
    const wiresSvg = findByClass(tree, 'tkb-wires');
    assert.ok(wiresSvg, 'constellation replay renders .tkb-wires');
    const paths = [];
    renderTree(wiresSvg, (el) => { if (el.type === 'path' && el.props.d) paths.push(el.props.d); });
    assert.equal(paths.length, 1);
    const nums = paths[0].match(/-?\d+(?:\.\d+)?/g).map(Number);
    // M x1,y1 C c1x,c1y c2x,c2y x2,y2 -> indices 0, 2, 4, 6 are X coordinates
    for (const x of [nums[0], nums[2], nums[4], nums[6]]) {
      assert.ok(x >= 0 && x <= 680, `wire x=${x} must stay inside 680px container (d=${paths[0]})`);
    }
    assert.ok(nums[2] < nums[0], `rightmost-column wire must bow left (c1x=${nums[2]} < x1=${nums[0]})`);
  } finally {
    react.unmount();
  }
});

test('narrow blocked cards place conflict ahead of deps and fold excess blockers behind +N', () => {
  const crowded = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 2, subject: 'Done dep', description: '', status: 'completed', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 1, subject: 'Open A', description: '', status: 'in_progress', blockedBy: [], writeScopes: ['src/a.ts'], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
      { id: 'task-3', revision: 1, subject: 'Open B', description: '', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
      { id: 'task-4', revision: 1, subject: 'Blocked', description: '', status: 'pending', blockedBy: ['task-1', 'task-2', 'task-3'], writeScopes: ['src/a.ts'], ready: false, writeScopeWarnings: ['scope overlap'] },
    ],
  };
  const { slots } = boot({ agentTeam: crowded });
  const board = slots['sidebar.right.pane.tab'](sessionProps(crowded));
  let card4 = null;
  renderTree(board, (el) => { if (!card4 && el.props && el.props['data-task-id'] === 'task-4') card4 = el; });
  const depsRow = findByClass(card4, 'tkb-card__deps');
  const order = [];
  renderTree(depsRow, (el) => {
    if (el.props && typeof el.props.className === 'string') {
      const cls = el.props.className.split(' ')[0];
      if (['tkb-badge', 'tkb-conflict', 'tkb-dep', 'tkb-dep-more'].includes(cls)) order.push(cls);
    }
  });
  assert.deepEqual(order, ['tkb-badge', 'tkb-conflict', 'tkb-dep', 'tkb-dep', 'tkb-dep-more']);
  assert.equal(textOf(findByClass(depsRow, 'tkb-dep-more')).trim(), '+1');
  const shownDeps = [];
  renderTree(depsRow, (el) => { if (el.props && el.props.className === 'tkb-dep') shownDeps.push(textOf(el).trim()); });
  assert.deepEqual(shownDeps, ['#2', '#3'], 'open blockers take priority over completed ones');
});

test('ArrowDown and ArrowUp skip empty middle lanes during keyboard navigation', () => {
  const gapTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 1, subject: 'Pending one', description: '', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 2, subject: 'Done one', description: '', status: 'completed', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
    ],
  };
  const focused = [];
  const makeHit = (id) => ({
    id,
    classList: { contains: (c) => c === 'tkb-card__hit' },
    focus: () => focused.push(id),
    scrollIntoView: () => {},
  });
  const hit1 = makeHit('task-1');
  const hit2 = makeHit('task-2');
  const lane0 = { hasAttribute: () => false, querySelectorAll: () => [hit1] };
  const lane1 = { hasAttribute: () => false, querySelectorAll: () => [] };
  const lane2 = { hasAttribute: () => false, querySelectorAll: () => [hit2] };
  hit1.closest = () => lane0;
  hit2.closest = () => lane2;
  const grid = { querySelectorAll: () => [lane0, lane1, lane2] };
  const react = statefulReact();
  const { slots } = boot({ agentTeam: gapTeam }, { react });
  const tree = react.render(slots['sidebar.right.pane.tab'](sessionProps(gapTeam)), (el) => (el.props.className === 'tkb-lanes' ? grid : null));
  try {
    tree.props.onKeyDown({ key: 'ArrowDown', target: hit1, preventDefault: () => {} });
    tree.props.onKeyDown({ key: 'ArrowUp', target: hit2, preventDefault: () => {} });
    assert.deepEqual(focused, ['task-2', 'task-1']);
  } finally {
    react.unmount();
  }
});

test('returning from away triggers catch-up once the delayed pull lands within the grace window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const document = fakeDocument({ visibilityState: 'visible' });
  await withDocument(document, async () => {
    const react = statefulReact();
    const { slots } = boot({ agentTeam: rcTeam }, { react });
    let team = rcTeam;
    const render = () => react.render(slots['sidebar.right.pane.tab'](sessionProps(team)));
    try {
      render();
      document.visibilityState = 'hidden';
      document.listeners.filter((l) => l.type === 'visibilitychange').forEach((l) => l.listener());
      t.mock.timers.tick(5000);

      // User returns before the next pull has landed (still stale `rcTeam`).
      document.visibilityState = 'visible';
      document.listeners.filter((l) => l.type === 'visibilitychange').forEach((l) => l.listener());
      let tree = render();
      assert.equal(findByClass(tree, 'tkb-catchup').props['data-open'], undefined, 'no catch-up yet while data is stale');

      // 800ms later the pull lands with task-2 completed and task-3 unlocked.
      t.mock.timers.tick(800);
      team = {
        ...rcTeam,
        tasks: rcTeam.tasks.map((task) => {
          if (task.id === 'task-2') return { ...task, status: 'completed', revision: 4 };
          if (task.id === 'task-3') return { ...task, ready: true, revision: 2 };
          return task;
        }),
      };
      tree = render();
      tree = render();
      const catchup = findByClass(tree, 'tkb-catchup');
      assert.equal(catchup.props['data-open'], '', 'delayed pull within grace window triggers catch-up pill');
    } finally {
      react.unmount();
    }
  });
});

test('away return issues one pull and closes grace window immediately when unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const document = fakeDocument({ visibilityState: 'visible' });
  await withDocument(document, async () => {
    let pulls = 0;
    let remoteTeam = rcTeam;
    const react = statefulReact();
    const { slots } = boot(() => {
      pulls += 1;
      return { agentTeam: remoteTeam };
    }, { react });
    const Combined = ({ teamValue }) => {
      const props = {
        ...sessionProps(teamValue, { running: false }),
        useSessionStatus: (select) => select(new Map()),
      };
      return react.React.createElement(
        'div',
        null,
        react.React.createElement(slots['conversation.session.header.actions'], props),
        react.React.createElement(slots['sidebar.right.pane.tab'], props),
      );
    };
    try {
      let team = rcTeam;
      const draw = () => react.render(react.React.createElement(Combined, { teamValue: team }));
      draw();
      await Promise.resolve();
      await Promise.resolve();

      // Leave for 5s (under slow 10s cadence, no interval pull fires while away).
      document.visibilityState = 'hidden';
      document.listeners.filter((l) => l.type === 'visibilitychange').forEach((l) => l.listener());
      t.mock.timers.tick(5000);
      await Promise.resolve();
      const beforeReturnPulls = pulls;

      // Return with NO remote changes: fires exactly 1 catch-up pull, not 3 probes.
      document.visibilityState = 'visible';
      document.listeners.filter((l) => l.type === 'visibilitychange').forEach((l) => l.listener());
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(pulls - beforeReturnPulls, 1, 'away return fires exactly one pull instead of 3 probes');

      // Advance 2s (< 3.5s grace window): no 1.2s follow-up probe fires, and a LIVE task
      // transition is NOT mislabeled as away progress because the pull closed the window.
      t.mock.timers.tick(2000);
      await Promise.resolve();
      assert.equal(pulls - beforeReturnPulls, 1, 'no 1.2s follow-up probe fired on return');
      team = {
        ...rcTeam,
        tasks: rcTeam.tasks.map((task) => (task.id === 'task-2' ? { ...task, status: 'completed', revision: 4 } : task)),
      };
      let tree = draw();
      tree = draw();
      assert.equal(findByClass(tree, 'tkb-catchup').props['data-open'], undefined, 'live update after confirmed no-change pull is not mislabeled as away progress');
    } finally {
      react.unmount();
    }
  });
});

test('causal relay waits for staggered FLIP, merges concurrent completions, sequences unlock, and cancels on scroll', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const twoChain = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 1, subject: 'A', description: '', status: 'in_progress', blockedBy: [], writeScopes: [], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 1, subject: 'B', description: '', status: 'in_progress', blockedBy: [], writeScopes: [], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
      { id: 'task-3', revision: 1, subject: 'C', description: '', status: 'pending', blockedBy: ['task-1'], writeScopes: [], ready: false, writeScopeWarnings: [] },
      { id: 'task-4', revision: 1, subject: 'D', description: '', status: 'pending', blockedBy: ['task-2'], writeScopes: [], ready: false, writeScopeWarnings: [] },
    ],
  };

  let statusById = { 'task-1': 'in_progress', 'task-2': 'in_progress', 'task-3': 'pending', 'task-4': 'pending' };
  let commitStatusById = null;
  const laneBody = { getBoundingClientRect: () => ({ left: 0, top: 80, right: 680, bottom: 580, width: 680, height: 500 }) };
  const makeCardEl = (id, top) => ({
    parentElement: laneBody,
    style: {},
    classList: { add: () => {}, remove: () => {} },
    getAttribute: (name) => (name === 'data-task-id' ? id : (name === 'data-status' ? statusById[id] : null)),
    closest: () => ({ hasAttribute: () => false }),
    getBoundingClientRect: () => {
      const left = statusById[id] === 'completed' ? 460 : (statusById[id] === 'in_progress' ? 230 : 12);
      return { left, top, right: left + 200, bottom: top + 40, width: 200, height: 40 };
    },
    cloneNode: () => ({
      style: {},
      removeAttribute: () => {},
      setAttribute: () => {},
      animate: () => ({ cancel: () => {}, finished: new Promise(() => {}) }),
      parentNode: null,
    }),
    animate: () => ({ cancel: () => {} }),
  });
  const cardEls = [
    makeCardEl('task-1', 100),
    makeCardEl('task-2', 160),
    makeCardEl('task-3', 100),
    makeCardEl('task-4', 160),
  ];
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 680, bottom: 600, width: 680, height: 600 }),
    querySelectorAll: (selector) => (selector === '.tkb-card' ? cardEls : []),
  };
  const flights = { appendChild: () => {}, replaceChildren: () => {} };
  const hostFor = (el) => {
    if (el.props.className === 'tkb-root') {
      if (commitStatusById) {
        statusById = commitStatusById;
        commitStatusById = null;
      }
      return root;
    }
    if (el.props.className === 'tkb-flights') return flights;
    return null;
  };
  const react = statefulReact();
  const { slots } = boot({ agentTeam: twoChain }, { react });
  const render = (team) => react.render(slots['sidebar.right.pane.tab'](sessionProps(team)), hostFor);
  const findCard = (tree, id) => {
    let hit = null;
    renderTree(tree, (el) => { if (!hit && el.props && el.props['data-task-id'] === id) hit = el; });
    return hit;
  };

  try {
    render(twoChain);

    // Complete task-1 (unlocks task-3): FLIP flight runs 430ms.
    commitStatusById = { ...statusById, 'task-1': 'completed' };
    const step1 = {
      ...twoChain,
      tasks: twoChain.tasks.map((task) => {
        if (task.id === 'task-1') return { ...task, status: 'completed', revision: 2 };
        if (task.id === 'task-3') return { ...task, ready: true, revision: 2 };
        return task;
      }),
    };
    let tree = render(step1);
    tree = render(step1);
    assert.equal(findByClass(tree, 'tkb-wires'), null, 'relay wire waits while card is mid-flight');
    assert.ok(!findCard(tree, 'task-3').props.className.includes('is-unlocked'), 'unlock pulse waits for causal wire');

    // 200ms later, task-2 also completes before task-1's wire fired: both wires must merge!
    t.mock.timers.tick(200);
    commitStatusById = { ...statusById, 'task-2': 'completed' };
    const step2 = {
      ...step1,
      tasks: step1.tasks.map((task) => {
        if (task.id === 'task-2') return { ...task, status: 'completed', revision: 2 };
        if (task.id === 'task-4') return { ...task, ready: true, revision: 2 };
        return task;
      }),
    };
    render(step2);

    // After 450ms from step2, BOTH relay wires shoot together, and unlock pulse follows 120ms later.
    t.mock.timers.tick(450);
    tree = render(step2);
    const wiresSvg = findByClass(tree, 'tkb-wires');
    assert.ok(wiresSvg, 'merged relay wires fire once flight lands');
    const paths = [];
    renderTree(wiresSvg, (el) => { if (el.type === 'path' && el.props.d) paths.push(el.props.d); });
    assert.equal(paths.length, 2, 'task-1 relay was merged with task-2 instead of dropped');
    assert.ok(!findCard(tree, 'task-3').props.className.includes('is-unlocked'), 'unlock pulse triggers after wire starts');

    t.mock.timers.tick(130);
    tree = render(step2);
    assert.ok(findCard(tree, 'task-3').props.className.includes('is-unlocked'), 'task-3 pulses as wire arrives');
    assert.ok(findCard(tree, 'task-4').props.className.includes('is-unlocked'), 'task-4 pulses as wire arrives');

    // Verify scroll cancels pending delayed relay timer.
    t.mock.timers.tick(1000);
    commitStatusById = { 'task-1': 'in_progress', 'task-2': 'in_progress', 'task-3': 'pending', 'task-4': 'pending' };
    render(twoChain);
    commitStatusById = { ...statusById, 'task-1': 'completed' };
    tree = render(step1);
    findByClass(tree, 'tkb-lanes').props.onScrollCapture();
    t.mock.timers.tick(600);
    tree = render(step1);
    assert.equal(findByClass(tree, 'tkb-wires'), null, 'scrolling during flight cancels queued relay wire');
  } finally {
    react.unmount();
  }
});

test('fallback team and catalog channels notify independently without cross-rerenders', () => {
  const reactTitle = statefulReact();
  let setCount = 0;
  const countingReact = {
    ...reactTitle,
    React: {
      ...reactTitle.React,
      useState(init) {
        const [val, setVal] = reactTitle.React.useState(init);
        return [val, (next) => { setCount += 1; return setVal(next); }];
      },
    },
  };
  const { plugin, slots } = boot({ agentTeam: rcTeam }, { react: countingReact });
  try {
    countingReact.render(countingReact.React.createElement(slots['sidebar.right.pane.tab.title'], sessionProps(rcTeam)));
    plugin.__internals.storeFallbackCatalog('S-lead', [{ id: 'S-b', label: 'Bob' }]);
    plugin.__internals.storeFallbackCatalog('S-lead', [{ id: 'S-b', label: 'Bob' }, { id: 'S-c', label: 'Cara' }]);
    assert.equal(setCount, 0, 'catalog updates never bump TeamKanbanTitle (useTeamSource)');

    plugin.__internals.storeFallbackTeam('S-lead', {
      ...rcTeam,
      tasks: rcTeam.tasks.map((task) => (task.id === 'task-2' ? { ...task, status: 'completed', revision: 4 } : task)),
    });
    assert.equal(setCount, 1, 'team update bumps useTeamSource once');
  } finally {
    countingReact.unmount();
  }
});

test('ordinary running subagent on rc.3 does not push a finished all-done board into fast polling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const doneTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 2, subject: 'One', description: '', status: 'completed', blockedBy: [], writeScopes: [], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
    ],
  };
  let pulls = 0;
  const { slots, effects } = boot(() => {
    pulls += 1;
    return { agentTeam: doneTeam };
  });
  const props = {
    ...sessionProps(doneTeam, { running: false }),
    useProjection: (key) => {
      if (key === 'agentTeam') return doneTeam;
      if (key === 'subagentCatalog') return [{ id: 'S-sub', label: 'Explorer' }];
      return undefined;
    },
    useSessionStatus: (select) => select(new Map([['S-sub', { running: true }]])),
  };
  slots['conversation.session.header.actions'](props);
  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  try {
    // Drain the 3 initial idle settle probes (0, 1200, 3600ms), flushing microtasks between each.
    t.mock.timers.tick(0);
    await Promise.resolve();
    t.mock.timers.tick(1200);
    await Promise.resolve();
    t.mock.timers.tick(2400);
    await Promise.resolve();
    const afterProbes = pulls;
    assert.equal(afterProbes, 3, 'idle mode runs only the 3 initial settle probes');

    // Advance 15s in 2.5s steps: must stay on 30s idle interval, NOT 2.5s fast polling.
    for (let i = 0; i < 6; i += 1) {
      t.mock.timers.tick(2500);
      await Promise.resolve();
    }
    assert.equal(pulls, afterProbes, 'running ordinary subagent must not trigger 2.5s fast polling on an all-done board');
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('watcher clears sessionTaskClocks when the team is disabled so re-enabling starts fresh', () => {
  const react = statefulReact();
  const { plugin, slots } = boot({ agentTeam: rcTeam }, { react });
  try {
    react.render(slots['conversation.session.header.actions'](sessionProps(rcTeam, { running: false })));
    assert.ok(plugin.__internals.sessionTaskClocks.has('S-lead'), 'clock is tracked while team is active');

    const disabled = { ...rcTeam, enabled: false };
    react.render(slots['conversation.session.header.actions'](sessionProps(disabled, { running: false })));
    assert.equal(plugin.__internals.sessionTaskClocks.has('S-lead'), false, 'disabling team clears cached task clock');
  } finally {
    react.unmount();
  }
});

test('switching sessions invalidates in-flight disable promises immediately during render before passive effects', async () => {
  await withDocument(fakeDocument(), async () => {
    let rejectFirst;
    const react = statefulReact();
    const { slots } = boot({ agentTeam: rcTeam }, {
      react,
      teamControlResult: () => new Promise((_, reject) => { rejectFirst = reject; }),
    });
    const propsA = sessionProps(rcTeam, { sessionId: 'S-A' });
    const propsB = sessionProps(rcTeam, { sessionId: 'S-B' });
    try {
      let tree = react.render(slots['sidebar.right.pane.tab'](propsA));
      findByClass(tree, 'tkb-team__btn').props.onClick({ stopPropagation: () => {} });
      tree = react.render(slots['sidebar.right.pane.tab'](propsA));
      findByClass(tree, 'tkb-team__danger').props.onClick({ stopPropagation: () => {} });

      // Switch to S-B: render phase itself increments sessionGenRef and clears teamBusyRef.
      tree = react.render(slots['sidebar.right.pane.tab'](propsB));
      rejectFirst(new Error('late A failure'));
      await Promise.resolve();
      await Promise.resolve();

      tree = react.render(slots['sidebar.right.pane.tab'](propsB));
      assert.equal(findByClass(tree, 'tkb-team__err'), null, 'late S-A rejection cannot write error into S-B');
      assert.equal(findByClass(tree, 'tkb-team__pop'), null, 'S-B dialog stays closed');
    } finally {
      react.unmount();
    }
  });
});

test('remounting a previously viewed board skips entering animation so catch-up highlights are not masked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const document = fakeDocument({ visibilityState: 'visible' });
  await withDocument(document, async () => {
    const react = statefulReact();
    const { slots } = boot({ agentTeam: rcTeam }, { react });
    try {
      // Cold mount on a fresh session runs the entry animation.
      const first = react.render(slots['sidebar.right.pane.tab'](sessionProps(rcTeam)));
      assert.equal(first.props['data-entering'], '', 'cold mount runs entry animation');

      // Switch to another right-sidebar tab (unmount stamps awaySnapshots.hiddenAt).
      react.unmount();
      t.mock.timers.tick(5000);

      // Remount the board with completed progress: skips `data-entering` and triggers catch-up immediately.
      const updated = {
        ...rcTeam,
        tasks: rcTeam.tasks.map((task) => (task.id === 'task-2' ? { ...task, status: 'completed', revision: 4 } : task)),
      };
      let second = react.render(slots['sidebar.right.pane.tab'](sessionProps(updated)));
      second = react.render(slots['sidebar.right.pane.tab'](sessionProps(updated)));
      assert.equal(second.props['data-entering'], undefined, 'returning to a viewed board skips cold entry animation');
      assert.equal(findByClass(second, 'tkb-catchup').props['data-open'], '', 'catch-up triggers cleanly on remount');
    } finally {
      react.unmount();
    }
  });
});

test('sidebar refresh command pulls immediately, pauses fast polling while hidden, and recovers interval after failures', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const document = fakeDocument({ visibilityState: 'visible' });
  await withDocument(document, async () => {
    let pulls = 0;
    let failCount = 3;
    let boundCommands = null;
    const react = statefulReact();
    const { slots } = boot(() => {
      pulls += 1;
      if (failCount > 0) {
        failCount -= 1;
        throw new Error('transient ipc failure');
      }
      return { agentTeam: rcTeam };
    }, { react });
    const makeProps = () => ({
      ...sessionProps(rcTeam, { running: true }),
      useTabInfo: () => ({
        tab: {
          actions: {
            bindCommands: (cmds) => {
              boundCommands = cmds;
              return () => {};
            },
          },
        },
      }),
    });
    const Combined = () => react.React.createElement(
      'div',
      null,
      react.React.createElement(slots['conversation.session.header.actions'], makeProps()),
      react.React.createElement(slots['sidebar.right.pane.tab'], makeProps()),
    );
    try {
      react.render(react.React.createElement(Combined));
      await Promise.resolve();
      // 3 consecutive failures stop the fast interval (t=0, 2500, 5000).
      t.mock.timers.tick(2500);
      await Promise.resolve();
      t.mock.timers.tick(2500);
      await Promise.resolve();
      assert.equal(pulls, 3);
      t.mock.timers.tick(5000);
      await Promise.resolve();
      assert.equal(pulls, 3, 'stopped after 3 consecutive failures');

      // Clicking the sidebar Refresh button fires an immediate fallback pull and restarts the interval.
      assert.ok(boundCommands && typeof boundCommands.refresh === 'function');
      boundCommands.refresh();
      await Promise.resolve();
      assert.equal(pulls, 4, 'refresh command triggers an immediate fallback pull');
      t.mock.timers.tick(2500);
      await Promise.resolve();
      assert.equal(pulls, 5, 'successful recovery pull restarts the fast polling interval');

      // Hiding the entire window pauses fast 2.5s polling; becoming visible pulls once immediately.
      document.visibilityState = 'hidden';
      document.listeners.filter((l) => l.type === 'visibilitychange').forEach((l) => l.listener());
      t.mock.timers.tick(10000);
      await Promise.resolve();
      assert.equal(pulls, 5, 'fast polling stays silent while the window is hidden');

      document.visibilityState = 'visible';
      document.listeners.filter((l) => l.type === 'visibilitychange').forEach((l) => l.listener());
      await Promise.resolve();
      assert.equal(pulls, 6, 'returning to visible pulls exactly once without double-firing');
    } finally {
      react.unmount();
    }
  });
});

test('narrow mates toggle expands with scroll flag and collapses back; resize clears overlays and replay clears spot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let roCallback = null;
  const prevRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(cb) { roCallback = cb; }
    observe() {}
    disconnect() {}
  };
  const manyMatesTeam = {
    enabled: true,
    members: [
      { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' },
      { id: 'S-1', name: 'Alice', role: 'teammate', phase: 'active' },
      { id: 'S-2', name: 'Bob', role: 'teammate', phase: 'active' },
      { id: 'S-3', name: 'Cara', role: 'teammate', phase: 'active' },
      { id: 'S-4', name: 'Dan', role: 'teammate', phase: 'active' },
    ],
    tasks: [
      { id: 'task-1', revision: 2, subject: 'One', description: '', status: 'completed', blockedBy: [], writeScopes: [], ownerName: 'Alice', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 3, subject: 'Two', description: '', status: 'completed', blockedBy: ['task-1'], writeScopes: [], ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
    ],
  };
  let rootWidth = 360;
  const root = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: rootWidth, bottom: 600, width: rootWidth, height: 600 }),
    querySelectorAll: () => [],
  };
  const react = statefulReact();
  const { slots } = boot({ agentTeam: manyMatesTeam }, { react });
  const draw = () => react.render(
    slots['sidebar.right.pane.tab'](sessionProps(manyMatesTeam)),
    (el) => (el.props.className === 'tkb-root' ? root : null),
  );
  try {
    let tree = draw();
    tree = draw();
    const moreBtn = findByClass(tree, 'tkb-mates__more');
    assert.equal(textOf(moreBtn).trim(), '+1');

    // Expand teammates on narrow width: gains data-expanded and shows collapse button.
    moreBtn.props.onClick({ stopPropagation: () => {} });
    tree = draw();
    assert.equal(findByClass(tree, 'tkb-mates').props['data-expanded'], '', 'expanded narrow mates strip enables horizontal scroll');
    const lessBtn = findByClass(tree, 'tkb-mates__more');
    assert.equal(textOf(lessBtn).trim(), '−');

    // Collapse back.
    lessBtn.props.onClick({ stopPropagation: () => {} });
    tree = draw();
    assert.equal(findByClass(tree, 'tkb-mates').props['data-expanded'], undefined);
    assert.equal(textOf(findByClass(tree, 'tkb-mates__more')).trim(), '+1');

    // Pin a mate, then click constellation replay -> spot is cleared so replay nodes are not dimmed.
    findByClass(tree, 'tkb-mc').props.onClick({ stopPropagation: () => {} });
    tree = draw();
    assert.ok(tree.props['data-spot'], 'mate is pinned');
    const replayBtn = findByClass(findByClass(tree, 'tkb-debrief'), 'tkb-debrief__btn');
    replayBtn.props.onClick();
    t.mock.timers.tick(40);
    tree = draw();
    assert.equal(tree.props['data-spot'], undefined, 'constellation replay clears active teammate spotlight');
    assert.equal(tree.props['data-constellation'], '', 'constellation replay is active');

    // Dragging the sidebar width clears active constellation/overlay state.
    rootWidth = 480;
    roCallback([{ contentRect: { width: 480 } }]);
    tree = draw();
    assert.equal(tree.props['data-constellation'], undefined, 'resizing container clears stale-coordinate overlays');
  } finally {
    react.unmount();
    if (prevRO === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prevRO;
  }
});

test('disabling the team calls the only exposed remote method', async () => {
  const { plugin, teamCalls, storage } = boot({ agentTeam: rcTeam });
  await plugin.__internals.disableTeam('S-lead');
  assert.deepEqual(teamCalls, [['S-lead', false]]);
  const record = JSON.parse(storage.get('team-kanban:diag.v1'));
  assert.equal(record.phase, 'team-disabled');
});

test('a host without the team service reports the missing control', async () => {
  const { plugin, storage } = boot({ agentTeam: rcTeam }, { teamControl: false });
  await assert.rejects(
    () => plugin.__internals.disableTeam('S-lead'),
    (err) => err && err.code === 'NO_TEAM_CONTROL' && /unavailable/.test(err.message),
  );
  const record = JSON.parse(storage.get('team-kanban:diag.v1'));
  assert.equal(record.phase, 'team-disable-failed');
  assert.equal(record.code, 'NO_TEAM_CONTROL');
});

test('disabling rejects when the host reports a failure', async () => {
  const { plugin, storage } = boot({ agentTeam: rcTeam }, {
    teamControlResult: { ok: false, error: { code: 'agent-teams/denied', message: 'permission denied' } },
  });
  await assert.rejects(
    () => plugin.__internals.disableTeam('S-lead'),
    (err) => err && err.code === 'agent-teams/denied' && /permission denied/.test(err.message),
  );
  const record = JSON.parse(storage.get('team-kanban:diag.v1'));
  assert.equal(record.phase, 'team-disable-failed');
  assert.equal(record.code, 'agent-teams/denied');

  const fallbackError = boot({ agentTeam: rcTeam }, {
    teamControlResult: { ok: false },
  });
  await assert.rejects(
    () => fallbackError.plugin.__internals.disableTeam('S-lead'),
    /the Host rejected the change/,
  );
});

test('disabling an idle and fully completed board automatically closes it', async () => {
  const completedTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 3, subject: 'Done', description: '', status: 'completed', blockedBy: [], writeScopes: [] },
    ],
  };
  const disabledTeam = { ...completedTeam, enabled: false };
  const tabs = [{ id: 'board-tab-1', kind: 'dsh-team-kanban.board', sessionId: 'S-lead' }];
  let currentValues = { agentTeam: completedTeam };

  const { plugin, slots, effects, closed } = boot(
    () => currentValues,
    {
      tabs,
      teamControlResult: async () => {
        currentValues = { agentTeam: disabledTeam };
        return { ok: true };
      },
    },
  );
  const props = sessionProps(completedTeam, { running: false });
  slots['conversation.session.header.actions'](props);
  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');

  try {
    /* Allow the initial mount probe (at 0ms) to run and confirm that the board
       remains open while the session projection is enabled. */
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closed.length, 0, 'the board remains open while enabled after initial mount probe');

    /* Now disable the team. Without requestSettle, an idle board with all tasks
       completed has plan === 'off' and would never probe again. */
    await plugin.__internals.disableTeam('S-lead');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const before = effects.length;
    slots['conversation.session.header.actions'](props);
    const late = effects.slice(before).map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    try {
      assert.deepEqual(closed, ['board-tab-1'], 'the board closes once the disabled projection lands');
    } finally {
      late.forEach((cleanup) => cleanup());
    }
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('a finished idle board closes once the Team is switched off elsewhere', async (t) => {
  /* rc.3 delivers no projection frames, and switching the Team off from the
     model menu moves neither `running` nor any task revision. Only the quiet
     idle look can notice it. */
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const completedTeam = {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 3, subject: 'Done', description: '', status: 'completed', blockedBy: [], writeScopes: [] },
    ],
  };
  const tabs = [{ id: 'board-tab-1', kind: 'dsh-team-kanban.board', sessionId: 'S-lead' }];
  let currentValues = { agentTeam: completedTeam };
  const { plugin, slots, effects, closed } = boot(() => currentValues, { tabs });
  const props = sessionProps(completedTeam, { running: false });
  slots['conversation.session.header.actions'](props);
  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');

  try {
    t.mock.timers.tick(3600);
    await flush();
    assert.equal(closed.length, 0, 'the settle probes still see the Team on');

    currentValues = { agentTeam: { ...completedTeam, enabled: false } };
    t.mock.timers.tick(plugin.__internals.PULL_IDLE_MS);
    await flush();
    assert.equal(plugin.__internals.readFallbackTeam('S-lead').enabled, false, 'the idle look pulled the switch');

    const before = effects.length;
    slots['conversation.session.header.actions'](props);
    const late = effects.slice(before).map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    try {
      assert.deepEqual(closed, ['board-tab-1']);
    } finally {
      late.forEach((cleanup) => cleanup());
    }
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

/* The watcher measures the right column through the host DOM. */
const withColumn = (width, run) => withDocument(fakeDocument({ columnWidth: width }), run);

test('a failed open leaves a column the user already had open', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await withColumn(320, async () => {
    const { slots, effects, opened, layoutCalls } = boot({ agentTeam: rcTeam });
    slots['conversation.session.header.actions'](sessionProps(rcTeam, { running: true }));
    const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    try {
      t.mock.timers.tick(9000);
      assert.equal(opened.length, 7, 'the first attempt and all six retries ran');
      assert.ok(!layoutCalls.includes('close'), `the column must stay open, got ${layoutCalls.join(',')}`);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });
});

test('a failed open still folds back a column the plugin unfolded', async () => {
  await withColumn(0, async () => {
    const { slots, effects, layoutCalls } = boot({ agentTeam: rcTeam });
    slots['conversation.session.header.actions'](sessionProps(rcTeam, { running: true }));
    const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    try {
      assert.deepEqual(layoutCalls, ['open', 'close']);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });
});

test('a board that lands after its attempt gets its column back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await withColumn(0, async () => {
    const tabs = [];
    const { slots, effects, layoutCalls } = boot({ agentTeam: rcTeam }, { tabs });
    slots['conversation.session.header.actions'](sessionProps(rcTeam, { running: true }));
    const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    try {
      assert.deepEqual(layoutCalls, ['open', 'close'], 'the first check missed the tab');
      tabs.push({ id: 'late-1', kind: 'dsh-team-kanban.board', sessionId: 'S-lead' });
      t.mock.timers.tick(120);
      assert.deepEqual(layoutCalls, ['open', 'close', 'open']);
      // Remaining retries (400..9000ms) must be cancelled after landing.
      t.mock.timers.tick(9000);
      assert.deepEqual(layoutCalls, ['open', 'close', 'open']);
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  });
});

test('watcher syncs pulled subagentCatalog into the board header strip', async () => {
  const pulledCatalog = [
    { id: 'S-b', label: 'Bob' },
    { id: 'S-c', label: 'Cara' },
  ];
  const { plugin, slots, effects } = boot({ agentTeam: rcTeam, subagentCatalog: pulledCatalog });
  const props = sessionProps(rcTeam, { running: true });
  slots['conversation.session.header.actions'](props);
  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.deepEqual(plugin.__internals.readFallbackCatalog('S-lead'), pulledCatalog);
    const board = slots['sidebar.right.pane.tab'](props);
    const matesStrip = findByClass(board, 'tkb-mates');
    const stripText = textOf(matesStrip);
    assert.ok(stripText.includes('Bob') && stripText.includes('Cara'), `expected pulled teammates in strip, got: ${stripText}`);
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('visible tasks override an earlier unsupported mark and resume pulling', async () => {
  const refreshed = {
    ...rcTeam,
    tasks: rcTeam.tasks.map((task) => (task.id === 'task-2' ? { ...task, status: 'completed', revision: 4 } : task)),
  };
  const { plugin, slots, effects } = boot({ agentTeam: refreshed });
  plugin.__internals.markUnsupported('S-lead');
  assert.ok(plugin.__internals.unsupportedSessions.has('S-lead'));
  slots['conversation.session.header.actions'](sessionProps(rcTeam, { running: false }));
  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(plugin.__internals.readFallbackTeam('S-lead').tasks[1].status, 'completed');
    assert.ok(!plugin.__internals.unsupportedSessions.has('S-lead'));
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('plugin unload closes all matching tabs in a session and clears fallback caches', () => {
  const tabs = [
    { id: 'board-1', kind: 'dsh-team-kanban.board', sessionId: 'S-lead' },
    { id: 'board-2', kind: 'dsh-team-kanban.board', sessionId: 'S-lead' },
  ];
  const { plugin, closed, disposers } = boot({ agentTeam: rcTeam }, { tabs });
  plugin.__internals.storeFallbackTeam('S-lead', rcTeam);
  plugin.__internals.storeFallbackCatalog('S-lead', [{ id: 'S-b', label: 'Bob' }]);
  disposers.forEach((dispose) => { if (typeof dispose === 'function') dispose(); });
  assert.equal(plugin.__internals.readFallbackTeam('S-lead'), undefined);
  assert.equal(plugin.__internals.readFallbackCatalog('S-lead'), undefined);
  assert.deepEqual(closed, ['board-1', 'board-2'], 'all matching board tabs in the session are closed');
});

test('a chip left under the 0.3.x kind is closed and replaced', async () => {
  const tabs = [{ id: 'legacy-1', kind: 'team-board', sessionId: 'S-lead' }];
  const { slots, effects, opened, closed } = boot({ agentTeam: rcTeam }, { tabs });
  slots['conversation.session.header.actions'](sessionProps(rcTeam, { running: true }));

  const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.deepEqual(closed, ['legacy-1']);
    assert.deepEqual(opened[0], ['S-lead', 'dsh-team-kanban.board']);
  } finally {
    cleanups.forEach((cleanup) => cleanup());
  }
});

test('watcher marks a host without the Team projection and stops discovering', async () => {
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    const { plugin, slots, effects } = boot({ title: 'no team here' });
    const props = sessionProps(undefined, { running: true });
    slots['conversation.session.header.actions'](props);
    const cleanups = effects.map((effect) => effect()).filter((cleanup) => typeof cleanup === 'function');
    await new Promise((resolve) => setImmediate(resolve));
    try {
      assert.ok(plugin.__internals.unsupportedSessions.has('S-lead'));
      assert.ok(warnings.some((line) => line.includes('agentTeam')), 'the missing projection is reported once');
    } finally {
      cleanups.forEach((cleanup) => cleanup());
    }
  } finally {
    console.warn = warn;
  }
});

test('CSS adheres to host token whitelist and maintains semantic color protection', () => {
  const cssMatch = SOURCE.match(/const CSS = String\.raw`([\s\S]*?)`;/);
  assert.ok(cssMatch, 'CSS constant must exist');
  const css = cssMatch[1];

  // 1. DSW tokens whitelist (only tokens actively used in production client.js)
  const ALLOWED_DSW_TOKENS = new Set([
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-card-fill',
    '--dsw-alias-card-fill-hover',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-label-on-color',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-interactive-bg-active',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-state-business-tertiary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-warn-label',
    '--dsw-alias-state-warn-tertiary',
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-radius-sm',
    '--dsw-radius-md',
  ]);

  const usedTokens = [...new Set([...css.matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0]))];
  for (const token of usedTokens) {
    assert.ok(ALLOWED_DSW_TOKENS.has(token), `token ${token} must be in DSW whitelist`);
  }
  assert.ok(!usedTokens.includes('--dsw-alias-label-primary-inverted'), 'label-primary-inverted should have no remaining callers');

  // 2. Zero naked hex color codes and visual color keywords (expanded comprehensive check)
  const hexColors = [...css.matchAll(/#([0-9a-fA-F]{3,8})\b/g)].map((m) => m[0]);
  assert.deepEqual(hexColors, [], 'CSS must contain zero naked hex color codes');

  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const decls = stripped.split(';').map((s) => s.trim()).filter(Boolean);
  const COLOR_PROPS = /^(background|background-color|color|border|border-[a-z-]+|box-shadow|stroke|fill|outline|outline-color)$/;

  for (const d of decls) {
    const parts = d.split(':');
    if (parts.length < 2) continue;
    const prop = parts[0].trim().toLowerCase();
    const val = parts.slice(1).join(':').trim();
    if (COLOR_PROPS.test(prop) || val.includes('color-mix')) {
      const naked = val.match(/\b(white|black|red|green|blue|orange|purple|violet|yellow|gray|grey)\b/gi);
      assert.ok(!naked, `Naked color keyword "${naked}" found in ${prop}: ${val}`);
      const rgbHsl = val.match(/\b(rgba?|hsla?)\s*\(/gi);
      assert.ok(!rgbHsl, `Naked rgb/hsl function found in ${prop}: ${val}`);
    }
  }

  // 3. [data-s="done"] slot bar shape & color protection (4px slim bar + --tkb-c-done)
  const doneSlotRule = css.match(/\.tkb-slot\[data-s="done"\]\s+\.tkb-slot__bar\s*\{([^}]+)\}/);
  assert.ok(doneSlotRule, 'done slot bar rule must be present');
  assert.match(doneSlotRule[1], /height:\s*4px/, 'done slot bar must have 4px slim height for non-color channel distinction');
  assert.match(doneSlotRule[1], /--tkb-c-done/, 'done slot bar must use --tkb-c-done');
  assert.doesNotMatch(doneSlotRule[1], /--tkb-c-active/, 'done slot bar must not use --tkb-c-active');

  // 4. Completed checkmark glyph contrast protection (>= 3:1)
  const completedGlyphRule = css.match(/\.tkb-glyph--completed\s*\{([^}]+)\}/);
  assert.ok(completedGlyphRule, 'completed glyph rule must exist');
  assert.match(
    completedGlyphRule[1],
    /color-mix\(in srgb, var\(--tkb-c-done\) 80%, var\(--dsw-alias-label-primary\)\)/,
    'completed glyph must darken green for >= 3:1 contrast against white background and checkmark'
  );

  // 5. Tab title arc semantic progression (active blue in progress, success green on 100% complete)
  const titleArcRule = css.match(/\.tkb-title__arc\s*\{([^}]+)\}/);
  assert.ok(titleArcRule, 'title arc rule must exist');
  assert.match(titleArcRule[1], /stroke:\s*var\(--tkb-c-active\)/, 'title arc must default to tech-blue during progress');
  const titleDoneArcRule = css.match(/\.tkb-title\[data-done\]\s+\.tkb-title__arc\s*\{([^}]+)\}/);
  assert.ok(titleDoneArcRule, 'title data-done arc rule must exist');
  assert.match(titleDoneArcRule[1], /stroke:\s*var\(--tkb-c-done\)/, 'title arc must switch to green when fully done');

  // 6. Outlined danger button high-contrast protection (color-mix 85% red with WCAG AA >= 4.5:1)
  const dangerRule = css.match(/\}\s*\.tkb-team__danger\s*\{([^}]+)\}/);
  assert.ok(dangerRule, 'danger disarm button rule must exist');
  assert.match(dangerRule[1], /border:\s*1px\s+solid\s+var\(--dsw-alias-state-error-primary\)/, 'danger button must have red border');
  assert.match(
    dangerRule[1],
    /color:\s*color-mix\(in srgb, var\(--dsw-alias-state-error-primary\) 85%, var\(--dsw-alias-label-primary\)\)/,
    'danger button text must mix 85% error red for destructive semantic cue while maintaining WCAG AA'
  );

  // 7. Completed card background & border readability
  const completedCardRule = css.match(/\.tkb-card\[data-status="completed"\]\s*\{([^}]+)\}/);
  assert.ok(completedCardRule, 'completed card rule must exist');
  assert.match(completedCardRule[1], /var\(--dsw-alias-border-l2\)\s*40%/, 'completed card must use border-l2 40% for subtle boundary');

  // 8. Contrast-hardened text surfaces (warnline, alldone score, error banner, team error, pinned mate)
  const warnlineRule = css.match(/\.tkb-warnline\s*\{([^}]+)\}/);
  assert.ok(warnlineRule && /color-mix\(in srgb, var\(--dsw-alias-state-warn-label\) 60%, var\(--dsw-alias-label-primary\)\)/.test(warnlineRule[1]), 'warnline must mix warn-label 60% with label-primary for WCAG AA');
  const alldoneScoreRule = css.match(/\.tkb-root\[data-alldone\]\s+\.tkb-score__done\s*\{([^}]+)\}/);
  assert.ok(alldoneScoreRule && /color-mix\(in srgb, var\(--tkb-c-done\) 58%, var\(--dsw-alias-label-primary\)\)/.test(alldoneScoreRule[1]), 'alldone score must mix done green 58% with label-primary for WCAG AA');
  const bannerBoxRule = css.match(/\.tkb-banner__box\s*\{([^}]+)\}/);
  assert.ok(bannerBoxRule && /color-mix\(in srgb, var\(--tkb-c-error\) 85%, var\(--dsw-alias-label-primary\)\)/.test(bannerBoxRule[1]), 'banner box must mix error red 85% with label-primary for WCAG AA');
  const teamErrRule = css.match(/\.tkb-team__err\s*\{([^}]+)\}/);
  assert.ok(teamErrRule && /color-mix\(in srgb, var\(--dsw-alias-state-error-primary\) 85%, var\(--dsw-alias-label-primary\)\)/.test(teamErrRule[1]), 'team error must mix error red 85% with label-primary for WCAG AA');
  const pinnedMateRule = css.match(/\.tkb-mc\.is-pinned\s+\.tkb-mate\s*\{([^}]+)\}/);
  assert.ok(pinnedMateRule && /color-mix\(in srgb, var\(--tkb-c-active\) 55%, var\(--dsw-alias-label-primary\)\)/.test(pinnedMateRule[1]), 'pinned mate must mix active blue 55% with label-primary for WCAG AA');

  // 9. No orphaned keyframes
  const keyframesDefs = [...css.matchAll(/@keyframes\s+([a-z0-9-]+)/g)].map((m) => m[1]);
  assert.ok(keyframesDefs.length > 0, 'keyframes definitions should exist');
  for (const name of keyframesDefs) {
    const usages = [...css.matchAll(new RegExp(`\\b${name}\\b`, 'g'))];
    assert.ok(usages.length >= 2, `keyframe ${name} must be referenced outside its definition`);
  }
});

/**
 * Mathematical WCAG contrast verification fixtures & functions
 */
const HOST_FIXTURE = {
  metadata: {
    source: 'DeepSeek Harness 0.2.2-rc.3 · app.asar · lib/welcome/design-platform.css & base.css',
    extractedDate: '2026-11-16',
    dshRelease: '0.2.2-rc.3',
  },
  light: {
    '--dsw-alias-bg-base': '#fff',
    '--dsw-alias-bg-layer-1': '#fff',
    '--dsw-alias-bg-layer-2': '#fff',
    '--dsw-alias-card-fill': '#fafafa',
    '--dsw-alias-card-fill-hover': '#f5f5f5',
    '--dsw-alias-interactive-bg-hover': 'rgba(38, 49, 72, 0.06)',
    '--dsw-alias-interactive-bg-active': 'rgba(38, 49, 72, 0.1)',
    '--dsw-alias-border-l1': 'rgba(0, 0, 0, 0.04)',
    '--dsw-alias-border-l2': 'rgba(0, 0, 0, 0.1)',
    '--dsw-alias-border-l3': 'rgba(0, 0, 0, 0.12)',
    '--dsw-alias-label-primary': '#0f1115',
    '--dsw-alias-label-primary-inverted': '#fff',
    '--dsw-alias-label-secondary': '#61666b',
    '--dsw-alias-label-tertiary': '#81858c',
    '--dsw-alias-label-on-color': '#fff',
    '--dsw-alias-state-business-primary': '#4176e6',
    '--dsw-alias-state-business-tertiary': '#e4edfd',
    '--dsw-alias-state-success-primary': '#22c55e',
    '--dsw-alias-state-success-tertiary': '#e6faed',
    '--dsw-alias-state-warn-primary': '#f59e0b',
    '--dsw-alias-state-warn-label': '#dd8629',
    '--dsw-alias-state-warn-tertiary': '#fef5e7',
    '--dsw-alias-state-idle-primary': '#d4d4d4',
    '--dsw-alias-state-error-primary': '#ec1313',
    '--dsw-radius-sm': '8px',
    '--dsw-radius-md': '12px',
  },
  dark: {
    '--dsw-alias-bg-base': '#151517',
    '--dsw-alias-bg-layer-1': '#232324',
    '--dsw-alias-bg-layer-2': '#2c2c2e',
    '--dsw-alias-card-fill': '#212123',
    '--dsw-alias-card-fill-hover': '#292929',
    '--dsw-alias-interactive-bg-hover': 'rgba(255, 255, 255, 0.08)',
    '--dsw-alias-interactive-bg-active': 'rgba(255, 255, 255, 0.14)',
    '--dsw-alias-border-l1': 'rgba(255, 255, 255, 0.06)',
    '--dsw-alias-border-l2': 'rgba(255, 255, 255, 0.12)',
    '--dsw-alias-border-l3': 'rgba(255, 255, 255, 0.16)',
    '--dsw-alias-label-primary': '#f9fafb',
    '--dsw-alias-label-primary-inverted': '#353638',
    '--dsw-alias-label-secondary': '#cfd3d6',
    '--dsw-alias-label-tertiary': '#adb2b8',
    '--dsw-alias-label-on-color': '#fff',
    '--dsw-alias-state-business-primary': '#7aaaff',
    '--dsw-alias-state-business-tertiary': '#34415b',
    '--dsw-alias-state-success-primary': '#22c55e',
    '--dsw-alias-state-success-tertiary': '#233c2c',
    '--dsw-alias-state-warn-primary': '#f59e0b',
    '--dsw-alias-state-warn-label': '#dd8629',
    '--dsw-alias-state-warn-tertiary': '#27241f',
    '--dsw-alias-state-idle-primary': '#545557',
    '--dsw-alias-state-error-primary': '#f25a5a',
    '--dsw-radius-sm': '8px',
    '--dsw-radius-md': '12px',
  },
};

function sRGBtoLin(c) {
  const norm = c / 255;
  return norm <= 0.04045 ? norm / 12.92 : Math.pow((norm + 0.055) / 1.055, 2.4);
}
function lum(rgb) {
  return 0.2126 * sRGBtoLin(rgb[0]) + 0.7152 * sRGBtoLin(rgb[1]) + 0.0722 * sRGBtoLin(rgb[2]);
}
function cr(c1, c2) {
  const l1 = lum(c1);
  const l2 = lum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function parseHex(h) {
  if (h.length === 4) h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}
function mix(c1, c2, p1) {
  const p2 = 1 - p1;
  return [
    Math.round(c1[0] * p1 + c2[0] * p2),
    Math.round(c1[1] * p1 + c2[1] * p2),
    Math.round(c1[2] * p1 + c2[2] * p2),
  ];
}

test('semantic elements satisfy WCAG AA / non-text mathematical contrast thresholds', () => {
  // 1. Danger button & error message text (85% error red + 15% label-primary) against popup/banner surfaces
  for (const mode of ['light', 'dark']) {
    const tokens = HOST_FIXTURE[mode];
    const dangerText = mix(parseHex(tokens['--dsw-alias-state-error-primary']), parseHex(tokens['--dsw-alias-label-primary']), 0.85);
    const dangerCR = cr(dangerText, parseHex(tokens['--dsw-alias-bg-layer-2']));
    assert.ok(dangerCR >= 4.5, `${mode} danger/team__err contrast ${dangerCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);

    const bannerBg = mix(parseHex(tokens['--dsw-alias-state-error-primary']), parseHex(tokens['--dsw-alias-bg-base']), 0.08);
    const bannerCR = cr(dangerText, bannerBg);
    assert.ok(bannerCR >= 4.5, `${mode} banner title contrast ${bannerCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);

    // 2. Ready badge text (75% tech blue + 25% label) against business-tertiary background
    const readyText = mix(parseHex(tokens['--dsw-alias-state-business-primary']), parseHex(tokens['--dsw-alias-label-primary']), 0.75);
    const readyCR = cr(readyText, parseHex(tokens['--dsw-alias-state-business-tertiary']));
    assert.ok(readyCR >= 4.5, `${mode} ready badge contrast ${readyCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);

    // 3. Blocked badge & warnline text (60% warn amber + 40% label) against warn-tertiary background
    const warnText = mix(parseHex(tokens['--dsw-alias-state-warn-label']), parseHex(tokens['--dsw-alias-label-primary']), 0.6);
    const warnCR = cr(warnText, parseHex(tokens['--dsw-alias-state-warn-tertiary']));
    assert.ok(warnCR >= 4.5, `${mode} blocked/warnline contrast ${warnCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);

    // 4. Completed glyph ring (80% success green + 20% label) against base background
    const doneRing = mix(parseHex(tokens['--dsw-alias-state-success-primary']), parseHex(tokens['--dsw-alias-label-primary']), 0.8);
    const doneRingCR = cr(doneRing, parseHex(tokens['--dsw-alias-bg-base']));
    assert.ok(doneRingCR >= 3.0, `${mode} completed badge ring contrast ${doneRingCR.toFixed(2)}:1 must satisfy non-text contrast (>= 3.0:1)`);

    // 5. Downstream bottleneck pill (.tkb-unlocks), +N dep pill (.tkb-dep-more) & lane count pill
    const unlocksBg = mix(parseHex(tokens['--dsw-alias-label-primary']), parseHex(tokens['--dsw-alias-bg-base']), 0.06);
    const unlocksCR = cr(parseHex(tokens['--dsw-alias-label-secondary']), unlocksBg);
    assert.ok(unlocksCR >= 4.5, `${mode} unlocks pill contrast ${unlocksCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);

    // 6. All-done score, copied button & active constellation button (58% success green + 42% label-primary)
    const doneText = mix(parseHex(tokens['--dsw-alias-state-success-primary']), parseHex(tokens['--dsw-alias-label-primary']), 0.58);
    const doneTextCR = cr(doneText, parseHex(tokens['--dsw-alias-bg-base']));
    assert.ok(doneTextCR >= 4.5, `${mode} alldone score / copied button contrast ${doneTextCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);

    // 7. Pinned teammate avatar monogram (55% active blue + 45% label-primary on 18% active + layer-2)
    const pinnedText = mix(parseHex(tokens['--dsw-alias-state-business-primary']), parseHex(tokens['--dsw-alias-label-primary']), 0.55);
    const pinnedBg = mix(parseHex(tokens['--dsw-alias-state-business-primary']), parseHex(tokens['--dsw-alias-bg-layer-2']), 0.18);
    const pinnedCR = cr(pinnedText, pinnedBg);
    assert.ok(pinnedCR >= 4.5, `${mode} pinned mate contrast ${pinnedCR.toFixed(2)}:1 must satisfy WCAG AA (>= 4.5:1)`);
  }
});

test('prototype mock tokens adhere strictly to host design-platform fixture (anti-drift)', () => {
  const PROTO = readFileSync(new URL('../prototype/team-kanban-prototype.html', import.meta.url), 'utf8');
  const PKG_JSON = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

  // Enforce binding between fixture version and package.json compatibility
  assert.equal(
    PKG_JSON.dsh?.compatibility?.dshReleases?.[HOST_FIXTURE.metadata.dshRelease],
    'compatible',
    `HOST_FIXTURE (${HOST_FIXTURE.metadata.dshRelease}) must be declared compatible in package.json`
  );

  function parseThemeBlock(css, selector) {
    const match = css.match(new RegExp(selector + '\\s*\\{([^}]+)\\}'));
    assert.ok(match, `theme block ${selector} must exist in prototype`);
    const map = {};
    for (const line of match[1].split(';')) {
      const parts = line.split(':');
      if (parts.length === 2 && parts[0].trim().startsWith('--dsw-')) {
        map[parts[0].trim()] = parts[1].trim();
      }
    }
    return map;
  }

  const protoLight = parseThemeBlock(PROTO, 'body\\[data-theme="light"\\]');
  const protoDark = parseThemeBlock(PROTO, 'body\\[data-theme="dark"\\]');

  assert.equal(Object.keys(HOST_FIXTURE.light).length, 26, 'light fixture must have 26 verified tokens');
  assert.equal(Object.keys(HOST_FIXTURE.dark).length, 26, 'dark fixture must have 26 verified tokens');

  for (const [token, expected] of Object.entries(HOST_FIXTURE.light)) {
    assert.equal(protoLight[token], expected, `light token ${token} must match host fixture`);
  }
  for (const [token, expected] of Object.entries(HOST_FIXTURE.dark)) {
    assert.equal(protoDark[token], expected, `dark token ${token} must match host fixture`);
  }

  // Ensure deprecated purple token is absent everywhere
  assert.ok(!PROTO.includes('--dsw-alias-state-done-primary'), 'prototype must not contain --dsw-alias-state-done-primary');
  assert.ok(!SOURCE.includes('--dsw-alias-state-done-primary'), 'client.js must not contain --dsw-alias-state-done-primary');
});

test('prototype and client.js .tkb-* rules maintain strict bidirectional parity', () => {
  const PROTO = readFileSync(new URL('../prototype/team-kanban-prototype.html', import.meta.url), 'utf8');
  const cssMatch = SOURCE.match(/const CSS = String\.raw`([\s\S]*?)`;/);
  assert.ok(cssMatch, 'CSS constant must exist');
  const clientCss = cssMatch[1];

  function extractRules(cssText) {
    const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = new Map();
    let depth = 0;
    let selector = '';
    let body = '';
    let currentAtRule = '';

    let i = 0;
    while (i < clean.length) {
      const ch = clean[i];
      if (ch === '{') {
        depth++;
        if (depth === 1) {
          const lastBoundary = Math.max(clean.lastIndexOf('}', i - 1), clean.lastIndexOf(';', i - 1));
          const textBefore = clean.slice(lastBoundary + 1, i).trim();
          if (textBefore.startsWith('@')) {
            currentAtRule = textBefore.replace(/\s+/g, ' ');
          } else {
            selector = textBefore.replace(/\s+/g, ' ');
          }
        } else if (depth === 2 && currentAtRule) {
          const lastBoundary = Math.max(clean.lastIndexOf('{', i - 1), clean.lastIndexOf('}', i - 1));
          const textBefore = clean.slice(lastBoundary + 1, i).trim();
          selector = textBefore.replace(/\s+/g, ' ');
        }
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          if (!currentAtRule && selector.includes('.tkb-')) {
            rules.set(selector, body.replace(/\s+/g, ' ').trim());
          }
          selector = '';
          body = '';
          currentAtRule = '';
        } else if (depth === 1 && currentAtRule) {
          if (selector.includes('.tkb-')) {
            const qualified = `${currentAtRule} -> ${selector}`;
            rules.set(qualified, body.replace(/\s+/g, ' ').trim());
          }
          selector = '';
          body = '';
        }
      } else {
        if ((depth === 1 && !currentAtRule) || (depth === 2 && currentAtRule)) {
          body += ch;
        }
      }
      i++;
    }
    return rules;
  }

  const clientRules = extractRules(clientCss);
  const protoRules = extractRules(PROTO);

  // Whitelist of allowed unshared rules (client-only or prototype-only)
  const CLIENT_ONLY_SELECTORS = new Set();
  const PROTO_ONLY_SELECTORS = new Set(['.tkb-roll', '.tkb-roll__c', '.tkb-roll__in', '.tkb-roll__out']);

  let sharedCount = 0;
  for (const [sel, cBody] of clientRules) {
    if (protoRules.has(sel)) {
      const pBody = protoRules.get(sel).replace(/\s*\*\s*var\(--tkb-speed,\s*1\)/g, '');
      assert.equal(pBody, cBody, `rule for "${sel}" must be identical between prototype and client.js`);
      sharedCount++;
    } else {
      assert.ok(CLIENT_ONLY_SELECTORS.has(sel), `client-only rule "${sel}" must be explicitly in CLIENT_ONLY_SELECTORS whitelist`);
    }
  }

  for (const [sel] of protoRules) {
    if (!clientRules.has(sel)) {
      assert.ok(PROTO_ONLY_SELECTORS.has(sel), `prototype-only rule "${sel}" must be in PROTO_ONLY_SELECTORS`);
    }
  }

  assert.ok(sharedCount >= 180, `expected at least 180 shared rules between prototype and client.js, got ${sharedCount}`);
  assert.ok(clientRules.size >= 201, `expected at least 201 client .tkb-* rules, got ${clientRules.size}`);
  assert.ok(protoRules.size >= 184, `expected at least 184 prototype .tkb-* rules, got ${protoRules.size}`);
});
