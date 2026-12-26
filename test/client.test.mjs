import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/* Evaluate the browser module with a stub loader and return its pure helpers.
   Every call yields a fresh module, so module-level stores never leak between
   tests. React hooks are only touched at render time, which tests never do. */
function loadClient() {
  let definition;
  const window = { __ModuleLoader__: { load(value) { definition = value; } } };
  new Function('window', SOURCE)(window);
  const plugin = definition.factory((id) => {
    if (id === 'react') return { createElement: () => null };
    throw new Error(`unexpected require: ${id}`);
  });
  assert.equal(typeof plugin.apply, 'function');
  assert.ok(!Object.keys(plugin).includes('__internals'), 'internals must stay non-enumerable');
  return plugin.__internals;
}

const t = (key) => key;

/* desktop 0.2.2-rc.3: explicit switch, owner ids on tasks. */
function rcTeam(overrides = {}) {
  return {
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 3, subject: 'A', description: 'a', status: 'completed', blockedBy: [], writeScopes: ['src/a'], ownerId: 'S-lead', ownerName: 'lead', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 2, subject: 'B', description: '', status: 'in_progress', blockedBy: ['task-1'], writeScopes: [], ownerId: 'S-b', ownerName: 'bob', ready: true, writeScopeWarnings: [] },
      { id: 'task-3', revision: 1, subject: 'C', description: '', status: 'pending', blockedBy: ['task-2'], writeScopes: [], ready: false, writeScopeWarnings: [] },
    ],
    ...overrides,
  };
}

/* dsh 0.2.1-alpha.4: roster, no switch, no owner ids, Lead named "lead". */
function alphaTeam() {
  return {
    members: [
      { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' },
      { id: 'S-b', name: 'bob', role: 'teammate', phase: 'active' },
      { id: 'S-c', name: 'cara', role: 'teammate', phase: 'failed', error: 'spawn failed' },
    ],
    tasks: [
      { id: 'task-1', revision: 3, subject: 'A', description: '', status: 'completed', blockedBy: [], writeScopes: [], ownerName: 'lead', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 2, subject: 'B', description: '', status: 'in_progress', blockedBy: ['task-1'], writeScopes: [], ownerName: 'bob', ready: true, writeScopeWarnings: [] },
    ],
  };
}

function withoutTask(team, id) {
  return { ...team, tasks: team.tasks.filter((task) => task.id !== id) };
}

function withRevision(team, id, revision) {
  return { ...team, tasks: team.tasks.map((task) => (task.id === id ? { ...task, revision } : task)) };
}

test('normalizeTeam keeps the rc.3 shape', () => {
  const { normalizeTeam } = loadClient();
  const team = normalizeTeam(rcTeam(), 'S-lead');
  assert.equal(team.enabled, true);
  assert.equal(team.members, null);
  assert.equal(team.leadId, 'S-lead');
  assert.deepEqual(team.tasks.map((task) => [task.id, task.ownerId]), [
    ['task-1', 'S-lead'],
    ['task-2', 'S-b'],
    ['task-3', undefined],
  ]);
  assert.equal(normalizeTeam(rcTeam({ enabled: false }), 'S-lead').enabled, false);
});

test('normalizeTeam reads the alpha.4 roster shape', () => {
  const { normalizeTeam } = loadClient();
  const team = normalizeTeam(alphaTeam(), 'S-lead');
  assert.equal(team.enabled, true, 'a Team with tasks is on without a switch');
  assert.equal(team.leadId, 'S-lead');
  assert.equal(team.tasks[0].ownerId, 'S-lead', 'the literal "lead" resolves to the Lead');
  assert.equal(team.tasks[1].ownerId, 'S-b', 'teammate names resolve through the roster');
  assert.deepEqual(team.members.find((member) => member.id === 'S-c'), {
    id: 'S-c', name: 'cara', role: 'teammate', phase: 'failed', error: 'spawn failed',
  });
});

test('normalizeTeam infers the implicit switch from tasks and teammates', () => {
  const { normalizeTeam } = loadClient();
  const lead = { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' };
  assert.equal(normalizeTeam({ members: [lead], tasks: [] }, 'S-lead').enabled, false);
  const mate = { id: 'S-b', name: 'bob', role: 'teammate', phase: 'provisioning' };
  assert.equal(normalizeTeam({ members: [lead, mate], tasks: [] }, 'S-lead').enabled, true);
});

test('normalizeTeam drops deleted and unknown statuses', () => {
  const { normalizeTeam } = loadClient();
  const raw = rcTeam();
  raw.tasks[1] = { ...raw.tasks[1], status: 'deleted' };
  raw.tasks[2] = { ...raw.tasks[2], status: 'cancelled' };
  assert.deepEqual(normalizeTeam(raw, 'S-lead').tasks.map((task) => task.id), ['task-1']);
});

test('normalizeTeam treats absent or unreadable values as unknown and warns once', () => {
  const { normalizeTeam } = loadClient();
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    assert.equal(normalizeTeam(undefined, 'S'), undefined);
    assert.equal(normalizeTeam(null, 'S'), undefined);
    assert.equal(normalizeTeam({}, 'S'), undefined);
    assert.equal(normalizeTeam({ tasks: 'nope' }, 'S'), undefined);
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
});

test('normalizeTeam returns one object per raw value and content', () => {
  const { normalizeTeam } = loadClient();
  const raw = rcTeam();
  const first = normalizeTeam(raw, 'S-lead');
  assert.equal(normalizeTeam(raw, 'S-lead'), first);
  raw.tasks[2] = { ...raw.tasks[2], status: 'in_progress', revision: 2 };
  const second = normalizeTeam(raw, 'S-lead');
  assert.notEqual(second, first, 'an in-place change must not serve the old view');
  assert.equal(second.tasks[2].status, 'in_progress');
});

test('a pull after a deletion beats the stale projection', () => {
  const { newestTeam, storeFallbackTeam, readFallbackTeam, normalizeTeam } = loadClient();
  const stale = rcTeam();
  assert.equal(newestTeam(stale, stale, undefined), stale);
  storeFallbackTeam('S', withoutTask(stale, 'task-3'));
  const chosen = newestTeam(stale, stale, readFallbackTeam('S'));
  assert.equal(chosen, readFallbackTeam('S'));
  assert.equal(normalizeTeam(chosen, 'S').tasks.length, 2);
});

test('a pull that empties the board beats the stale projection', () => {
  const { newestTeam, storeFallbackTeam, readFallbackTeam, normalizeTeam } = loadClient();
  const stale = rcTeam();
  newestTeam(stale, undefined, undefined);
  storeFallbackTeam('S', rcTeam({ tasks: [] }));
  const chosen = newestTeam(stale, stale, readFallbackTeam('S'));
  assert.equal(normalizeTeam(chosen, 'S').tasks.length, 0);
});

test('a switch or failure change without revisions still lands', () => {
  const { newestTeam, storeFallbackTeam, readFallbackTeam, normalizeTeam } = loadClient();
  const stale = rcTeam();
  newestTeam(stale, undefined, undefined);
  storeFallbackTeam('S', rcTeam({ enabled: false }));
  assert.equal(normalizeTeam(newestTeam(stale, stale, readFallbackTeam('S')), 'S').enabled, false);

  const failing = rcTeam({ failure: 'bad record' });
  storeFallbackTeam('F', failing);
  newestTeam(stale, undefined, undefined);
  assert.equal(normalizeTeam(newestTeam(stale, undefined, readFallbackTeam('F')), 'F').failure, 'bad record');
});

test('shared task revisions outrank first sight', () => {
  const { newestTeam, compareTeams } = loadClient();
  const newer = withRevision(rcTeam(), 'task-2', 5);
  newestTeam(newer, undefined, undefined);
  const lateStaleCopy = rcTeam();
  assert.equal(compareTeams(lateStaleCopy, newer), -1);
  assert.equal(newestTeam(newer, lateStaleCopy, undefined), newer);
  assert.equal(newestTeam(lateStaleCopy, newer, undefined), newer);
});

test('a re-confirmed pull wins back over a newer-seen equal-revision value', () => {
  const { newestTeam, storeFallbackTeam, readFallbackTeam } = loadClient();
  storeFallbackTeam('S', rcTeam());
  const pulled = readFallbackTeam('S');
  const laterFrame = rcTeam({ enabled: false });
  assert.equal(newestTeam(laterFrame, undefined, pulled), laterFrame, 'seen after the pull, so newer');
  storeFallbackTeam('S', rcTeam());
  assert.equal(readFallbackTeam('S'), pulled, 'an equal pull keeps the stored object');
  assert.equal(newestTeam(laterFrame, undefined, readFallbackTeam('S')), pulled);
});

test('the fallback store keeps identity for equal pulls and stays bounded', () => {
  const { storeFallbackTeam, readFallbackTeam, FALLBACK_LIMIT } = loadClient();
  const first = rcTeam();
  storeFallbackTeam('S', first);
  storeFallbackTeam('S', rcTeam());
  assert.equal(readFallbackTeam('S'), first);
  const changed = withRevision(rcTeam(), 'task-3', 2);
  storeFallbackTeam('S', changed);
  assert.equal(readFallbackTeam('S'), changed);

  for (let index = 0; index <= FALLBACK_LIMIT; index += 1) storeFallbackTeam(`s${index}`, rcTeam());
  assert.equal(readFallbackTeam('S'), undefined, 'the oldest Session is evicted');
  assert.ok(readFallbackTeam(`s${FALLBACK_LIMIT}`));
});

test('a stored pull clears the unsupported mark', () => {
  const { markUnsupported, unsupportedSessions, storeFallbackTeam } = loadClient();
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    markUnsupported('S');
    markUnsupported('S');
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1, 'the missing projection is reported once per Session');
  assert.ok(unsupportedSessions.has('S'));
  storeFallbackTeam('S', rcTeam());
  assert.ok(!unsupportedSessions.has('S'));
});

test('pullPlan only pulls fast for a Team at work', () => {
  const { pullPlan, normalizeTeam } = loadClient();
  const idle = { running: false, teamRunning: false, unsupported: false };
  const open = normalizeTeam(rcTeam(), 'S-lead');
  const done = normalizeTeam(rcTeam({
    tasks: rcTeam().tasks.map((task) => ({ ...task, status: 'completed' })),
  }), 'S-lead');
  const empty = normalizeTeam(rcTeam({ tasks: [] }), 'S-lead');
  const off = normalizeTeam(rcTeam({ enabled: false }), 'S-lead');

  assert.equal(pullPlan(open, { ...idle, running: true }), 'fast');
  assert.equal(pullPlan(open, { ...idle, teamRunning: true }), 'fast');
  assert.equal(pullPlan(open, idle), 'slow', 'unfinished work with unknown activity');
  assert.equal(pullPlan(open, { ...idle, unsupported: true }), 'slow', 'visible tasks override the mark');
  assert.equal(pullPlan(done, idle), 'idle', 'a finished board still follows its Team switch');
  assert.equal(pullPlan(done, { ...idle, running: true }), 'fast');

  assert.equal(pullPlan(undefined, idle), 'off');
  assert.equal(pullPlan(undefined, { ...idle, running: true }), 'slow');
  assert.equal(pullPlan(empty, { ...idle, running: true }), 'slow');
  assert.equal(pullPlan(off, { ...idle, running: true }), 'slow');
  assert.equal(pullPlan(empty, { ...idle, running: true, unsupported: true }), 'off');
});

test('buildModel takes teammates from the roster and names the Lead', () => {
  const { normalizeTeam, buildModel, ownerDisplay } = loadClient();
  const team = normalizeTeam(alphaTeam(), 'S-lead');
  const catalog = [{ id: 'S-x', name: 'plain-subagent' }];
  const statuses = new Map([['S-b', { running: true }]]);
  const model = buildModel(team, catalog, statuses, {}, 'S-lead');
  assert.equal(model.leadId, 'S-lead');
  assert.deepEqual(model.mates.map((mate) => [mate.id, mate.lead, mate.running, mate.phase]), [
    ['S-lead', true, false, 'active'],
    ['S-b', false, true, 'active'],
    ['S-c', false, false, 'failed'],
  ]);
  assert.equal(ownerDisplay(team.tasks[0], model, t), 'card.lead', 'never the raw "lead"');
  assert.equal(ownerDisplay(team.tasks[1], model, t), 'bob');
});

test('buildModel falls back to the subagent catalog without a roster', () => {
  const { normalizeTeam, buildModel } = loadClient();
  const team = normalizeTeam(rcTeam(), 'S-lead');
  const catalog = [{ id: 'S-b', label: 'Bob' }];
  const model = buildModel(team, catalog, new Map(), { 'S-b': { running: true } }, 'S-lead');
  assert.deepEqual(model.mates.map((mate) => [mate.id, mate.label, mate.running]), [
    ['S-lead', '', false],
    ['S-b', 'Bob', true],
  ]);
  assert.deepEqual(model.lanes.pending.map((task) => task.id), ['task-3']);
  assert.deepEqual(model.dependents.get('task-1'), ['task-2']);
});

test('disambiguateMonos keeps unique initials compact and resolves colliding names', () => {
  const { disambiguateMonos } = loadClient();
  const unique = disambiguateMonos([
    { id: '1', label: 'Bob' },
    { id: '2', label: 'Cara' },
  ]);
  assert.equal(unique.get('1'), 'B');
  assert.equal(unique.get('2'), 'C');

  const colliding = disambiguateMonos([
    { id: 'w1', label: 'worker-1' },
    { id: 'w2', label: 'worker-2' },
    { id: 'sa', label: 'subagent-alpha' },
    { id: 'sb', label: 'subagent-beta' },
    { id: 'c1', label: '探索者甲' },
    { id: 'c2', label: '探索者乙' },
    { id: 'dup1', label: 'runner' },
    { id: 'dup2', label: 'runner' },
  ]);
  assert.equal(colliding.get('w1'), 'W1');
  assert.equal(colliding.get('w2'), 'W2');
  assert.equal(colliding.get('sa'), 'SA');
  assert.equal(colliding.get('sb'), 'SB');
  assert.equal(colliding.get('c1'), '探甲');
  assert.equal(colliding.get('c2'), '探乙');
  assert.equal(colliding.get('dup1'), 'R1');
  assert.equal(colliding.get('dup2'), 'R2');
});

test('computeCriticalPath solves longest DAG chain and tolerates cycles', () => {
  const { computeCriticalPath } = loadClient();
  const tasks = [
    { id: 'task-1', blockedBy: [], writeScopes: ['a.ts'] },
    { id: 'task-2', blockedBy: ['task-1'], writeScopes: ['b.ts'] },
    { id: 'task-3', blockedBy: ['task-1'], writeScopes: ['b.ts', 'c.ts'] },
    { id: 'task-4', blockedBy: ['task-2'], writeScopes: [] },
    { id: 'task-5', blockedBy: ['task-3', 'task-4'], writeScopes: ['d.ts'] },
  ];
  const crit = computeCriticalPath(tasks);
  assert.equal(crit.depth, 4);
  assert.deepEqual(crit.pathIds, ['task-1', 'task-2', 'task-4', 'task-5']);
  assert.equal(crit.maxStage, 3);
  assert.deepEqual(crit.scopes, ['a.ts', 'b.ts', 'c.ts', 'd.ts']);

  const cyclic = [
    { id: 'task-1', blockedBy: ['task-2'], writeScopes: [] },
    { id: 'task-2', blockedBy: ['task-1'], writeScopes: [] },
  ];
  const cycRes = computeCriticalPath(cyclic);
  assert.ok(cycRes.depth >= 1 && cycRes.depth <= 2, 'cycles terminate safely');

  const parallel = [
    { id: 'task-1', blockedBy: [], writeScopes: [] },
    { id: 'task-2', blockedBy: [], writeScopes: [] },
  ];
  const parRes = computeCriticalPath(parallel);
  assert.equal(parRes.maxStage, 0);
  assert.equal(parRes.criticalSet.size, 2, 'flat parallel tasks all light up together');
});

test('detectStall flags idle owners, failed teammates, and long-running tasks', () => {
  const { detectStall } = loadClient();
  const activeTask = { id: 'task-2', status: 'in_progress', ownerId: 'S-b' };
  assert.equal(detectStall(activeTask, true, { phase: 'active' }, 0, 30000), null);
  assert.deepEqual(detectStall(activeTask, true, { phase: 'active' }, 0, 195000), { kind: 'long', minutes: 3 });
  assert.equal(detectStall(activeTask, false, { phase: 'provisioning' }, 9000, 9000), null, 'starting teammates do not false-alarm');
  assert.equal(detectStall(activeTask, false, { phase: 'active' }, 1500, 1500), null, 'grace window suppresses sub-4s jitter');
  assert.deepEqual(detectStall(activeTask, false, { phase: 'active' }, 5000, 5000), { kind: 'stalled' });
  assert.deepEqual(detectStall(activeTask, false, { phase: 'failed', error: 'oom' }, 0, 0), { kind: 'error', reason: 'oom' });
  assert.equal(detectStall({ ...activeTask, status: 'pending' }, false, null, 9000, 9000), null);
});

test('diffCatchup and debrief/steer builders synthesize away deltas and prompts', () => {
  const { diffCatchup, normalizeTeam, buildModel, computeCriticalPath, buildSteerPrompt, buildDebriefMarkdown } = loadClient();
  const before = new Map([
    ['task-1', { status: 'in_progress', ready: true }],
    ['task-2', { status: 'pending', ready: true }],
    ['task-3', { status: 'pending', ready: false }],
  ]);
  const after = [
    { id: 'task-1', status: 'completed', ready: true },
    { id: 'task-2', status: 'in_progress', ready: true },
    { id: 'task-3', status: 'pending', ready: true },
  ];
  const diff = diffCatchup(before, after);
  assert.deepEqual(diff.doneIds, ['task-1']);
  assert.deepEqual(diff.activeIds, ['task-2']);
  assert.deepEqual(diff.unlockedIds, ['task-3']);
  assert.equal(diff.totalChanges, 3);

  const team = normalizeTeam({
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 2, subject: 'Spec', description: '', status: 'completed', blockedBy: [], writeScopes: ['spec.md'], ownerId: 'S-lead', ownerName: 'lead', ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 3, subject: 'Impl', description: '', status: 'completed', blockedBy: ['task-1'], writeScopes: ['auth.ts'], ownerId: 'S-b', ownerName: 'bob', ready: true, writeScopeWarnings: [] },
    ],
  }, 'S-lead');
  const model = buildModel(team, [{ id: 'S-b', label: 'bob' }], new Map(), {}, 'S-lead');
  const crit = computeCriticalPath(model.tasks);
  const md = buildDebriefMarkdown(model, crit, (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k));
  assert.match(md, /#1 → #2/);
  assert.match(md, /`spec\.md`/);
  assert.match(md, /\[x\] #2 Impl \(bob\)/);

  const conflictTask = { id: 'task-2', subject: 'Impl', status: 'in_progress', writeScopeWarnings: ['overlap on auth.ts'] };
  assert.match(buildSteerPrompt(conflictTask, model, null, (k, v) => `${k}:${v ? v.warning : ''}`), /overlap on auth\.ts/);
});

test('teamSignature notices derived writeScopeWarnings, writeScopes and description changes', () => {
  const { teamSignature } = loadClient();
  const base = rcTeam();
  const withWarn = {
    ...base,
    tasks: base.tasks.map((task) => (task.id === 'task-2' ? { ...task, writeScopeWarnings: ['overlap with task-3'] } : task)),
  };
  const withScope = {
    ...base,
    tasks: base.tasks.map((task) => (task.id === 'task-2' ? { ...task, writeScopes: ['src/b.ts'] } : task)),
  };
  const withDesc = {
    ...base,
    tasks: base.tasks.map((task) => (task.id === 'task-2' ? { ...task, description: 'updated detail' } : task)),
  };
  assert.notEqual(teamSignature(base), teamSignature(withWarn));
  assert.notEqual(teamSignature(base), teamSignature(withScope));
  assert.notEqual(teamSignature(base), teamSignature(withDesc));
});

test('fallback catalog store preserves identity for equal pulls and stays bounded', () => {
  const { storeFallbackCatalog, readFallbackCatalog, FALLBACK_LIMIT } = loadClient();
  const first = [{ id: 'S-b', label: 'Bob' }];
  storeFallbackCatalog('S', first);
  storeFallbackCatalog('S', [{ id: 'S-b', label: 'Bob' }]);
  assert.equal(readFallbackCatalog('S'), first);
  const updated = [{ id: 'S-b', label: 'Bob' }, { id: 'S-c', label: 'Cara' }];
  storeFallbackCatalog('S', updated);
  assert.equal(readFallbackCatalog('S'), updated);

  for (let index = 0; index <= FALLBACK_LIMIT; index += 1) {
    storeFallbackCatalog(`s${index}`, [{ id: `m-${index}`, label: `M${index}` }]);
  }
  assert.equal(readFallbackCatalog('S'), undefined);
  assert.ok(readFallbackCatalog(`s${FALLBACK_LIMIT}`));
});

test('nextClockDelay schedules exact stall and minute boundaries without idle polling', () => {
  const { normalizeTeam, buildModel, syncSessionClock, nextClockDelay } = loadClient();
  const team = normalizeTeam(rcTeam(), 'S-lead');
  const t0 = 1_000_000;

  // Running task schedules straight to the 3-minute mark instead of polling every 4s.
  const runningModel = buildModel(team, [{ id: 'S-b', label: 'Bob' }], new Map([['S-b', { running: true }]]), {}, 'S-lead');
  const clock1 = syncSessionClock('S-run', runningModel, t0);
  const delayToLong = nextClockDelay(runningModel, clock1, t0 + 10_000);
  assert.ok(delayToLong >= 170_000 && delayToLong <= 170_200, `expected ~170s to 3m threshold, got ${delayToLong}`);
  const delayNextMinute = nextClockDelay(runningModel, clock1, t0 + 195_000);
  assert.ok(delayNextMinute >= 45_000 && delayNextMinute <= 45_200, `expected ~45s to 4m tick, got ${delayNextMinute}`);

  // Idle owner schedules right to the 4s stall boundary, then stops once stalled.
  const idleModel = buildModel(team, [{ id: 'S-b', label: 'Bob' }], new Map([['S-b', { running: false }]]), {}, 'S-lead');
  const clock2 = syncSessionClock('S-idle', idleModel, t0);
  const delayToStall = nextClockDelay(idleModel, clock2, t0 + 1_500);
  assert.ok(delayToStall >= 2_500 && delayToStall <= 2_600, `expected ~2.5s to 4s stall threshold, got ${delayToStall}`);
  assert.equal(nextClockDelay(idleModel, clock2, t0 + 5_000), Infinity, 'already stalled tasks need no further timer');
});

test('scopesOverlap matches exact, nested and glob scopes without false prefix hits', () => {
  const { scopesOverlap } = loadClient();
  assert.equal(scopesOverlap('src/auth.ts', './src/auth.ts'), true);
  assert.equal(scopesOverlap('src\\auth', 'src/auth/login.ts'), true);
  assert.equal(scopesOverlap('src/auth/*', 'src/auth/session.ts'), true);
  assert.equal(scopesOverlap('src/auth', 'src/auth2/login.ts'), false, 'sibling prefix must not collide');
  assert.equal(scopesOverlap('', 'src/auth.ts'), false);
});

test('participantNames counts actual task owners instead of unrelated subagentCatalog entries', () => {
  const { normalizeTeam, buildModel, participantNames, buildDebriefMarkdown, computeCriticalPath } = loadClient();
  const team = normalizeTeam({
    enabled: true,
    tasks: [
      { id: 'task-1', revision: 2, subject: 'Spec', description: '', status: 'completed', blockedBy: [], writeScopes: [], ownerId: 'S-b', ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
    ],
  }, 'S-lead');
  const catalog = [
    { id: 'S-b', label: 'Bob' },
    { id: 'S-extra-1', label: 'Explorer 1' },
    { id: 'S-extra-2', label: 'Explorer 2' },
  ];
  const model = buildModel(team, catalog, new Map(), {}, 'S-lead');
  assert.deepEqual(participantNames(model, t), ['Bob']);
  const md = buildDebriefMarkdown(model, computeCriticalPath(model.tasks), (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k));
  assert.ok(md.includes('Bob') && !md.includes('Explorer 1'));
});

test('unchanged fallback catalog pull does not out-rank a newer live projection', () => {
  const { storeFallbackCatalog, readFallbackCatalog, newestCatalog } = loadClient();
  const initial = [{ id: 'S-b', label: 'Bob' }];
  storeFallbackCatalog('S-cat', initial);

  // Live projection delivers a brand-new teammate after the initial pull.
  const live = [{ id: 'S-b', label: 'Bob' }, { id: 'S-c', label: 'Cara' }];
  assert.equal(newestCatalog(undefined, live, readFallbackCatalog('S-cat')), live);

  // A lagging in-flight pull returns the old single-teammate list: must NOT restamp over `live`.
  storeFallbackCatalog('S-cat', [{ id: 'S-b', label: 'Bob' }]);
  assert.equal(newestCatalog(undefined, live, readFallbackCatalog('S-cat')), live);

  // Once a later pull brings a genuine change, it wins cleanly.
  const newerPull = [{ id: 'S-b', label: 'Bob' }, { id: 'S-c', label: 'Cara' }, { id: 'S-d', label: 'Dan' }];
  storeFallbackCatalog('S-cat', newerPull);
  assert.equal(newestCatalog(undefined, live, readFallbackCatalog('S-cat')), newerPull);
});

test('syncSessionClock and nextClockDelay handle epoch-0 timestamps with explicit null sentinels', () => {
  const { normalizeTeam, buildModel, syncSessionClock, nextClockDelay } = loadClient();
  const team = normalizeTeam(rcTeam(), 'S-lead');
  const idleModel = buildModel(team, [{ id: 'S-b', label: 'Bob' }], new Map([['S-b', { running: false }]]), {}, 'S-lead');
  const clock = syncSessionClock('S-epoch0', idleModel, 0);
  const rec = clock.get('task-2');
  assert.equal(rec.startedAt, 0);
  assert.equal(rec.idleSince, 0);
  assert.equal(clock.get('task-1').startedAt, null);
  assert.equal(clock.get('task-1').idleSince, null);
  const delay = nextClockDelay(idleModel, clock, 1500);
  assert.ok(delay >= 2500 && delay <= 2600, `expected ~2.5s remaining from epoch 0, got ${delay}`);
  assert.equal(nextClockDelay(idleModel, clock, 5000), Infinity);
});

test('syncSessionClock does not accrue idleSince or startedAt while owner is provisioning', () => {
  const { normalizeTeam, buildModel, syncSessionClock, detectStall } = loadClient();
  const provisioningTeam = normalizeTeam({
    members: [
      { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' },
      { id: 'S-b', name: 'Bob', role: 'teammate', phase: 'provisioning' },
    ],
    tasks: [
      { id: 'task-1', revision: 1, subject: 'Booting', description: '', status: 'in_progress', blockedBy: [], writeScopes: [], ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
    ],
  }, 'S-lead');
  const provModel = buildModel(provisioningTeam, [], new Map(), {}, 'S-lead');
  const clock = syncSessionClock('S-prov', provModel, 10_000);
  assert.equal(clock.get('task-1').startedAt, null, 'provisioning wait is not billed as elapsed runtime');
  assert.equal(clock.get('task-1').idleSince, null, 'provisioning wait does not accrue idle stall time');

  // 10s later Bob finishes provisioning and flips to active, but has not started running yet.
  const activeTeam = normalizeTeam({
    members: [
      { id: 'S-lead', name: 'lead', role: 'lead', phase: 'active' },
      { id: 'S-b', name: 'Bob', role: 'teammate', phase: 'active' },
    ],
    tasks: [
      { id: 'task-1', revision: 1, subject: 'Booting', description: '', status: 'in_progress', blockedBy: [], writeScopes: [], ownerName: 'Bob', ready: true, writeScopeWarnings: [] },
    ],
  }, 'S-lead');
  const activeModel = buildModel(activeTeam, [], new Map(), {}, 'S-lead');
  syncSessionClock('S-prov', activeModel, 20_000);
  const rec = clock.get('task-1');
  assert.equal(rec.idleSince, 20_000, 'idle clock begins only after provisioning completes');
  assert.equal(detectStall(activeModel.tasks[0], false, activeModel.mateById.get('S-b'), 20_200 - rec.idleSince, 200), null, 'must not immediately false-alarm stalled right after provisioning');
});




