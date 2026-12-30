import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { apply } from '../lib/index.js';

// Exercise the public HTTP route with both documented DSH session shapes.
// Lifecycle/model execution is a double; real-runtime acceptance is separate.
// `forkData` is a DSH 0.4 host: history goes through sessionData.create and agents.createFromData.
function harness(modern, resumed = false, { imported = false, defaultSelection, agentPresets, agentTeams, tokenMeter, llm, prepare, sessionData, sessionTitle, attachments, forkData = false } = {}) {
  const records = new Map();
  const agents = new Map();
  const creations = [];
  const openData = new Set();
  const attached = [];
  let reads = 0;
  let resumes = 0;
  let defaultReads = 0;
  let route;
  function makeSession(id, events, meta = {}, inheritedEventCount = 0) {
    const header = { id, createdAt: 1, cwd: '/qa', ...meta };
    if (modern) header.isSeeded ??= false;
    const session = { id, header, snapshotCalls: 0 };
    if (modern) {
      session.inheritedEventCount = inheritedEventCount;
      session.snapshotEvents = () => { session.snapshotCalls++; return Object.freeze([...events]); };
      Object.defineProperty(session, 'seq', { get: () => events.length });
      Object.defineProperty(session, 'events', { get: () => { throw new Error('retired .events read'); } });
    } else session.events = events;
    const record = { session, events, live: true };
    records.set(id, record);
    return record;
  }
  function append(record, type, data) {
    record.events.push({ seq: record.events.length, time: record.events.length + 10, type, data });
  }
  function agentFor(record, options = { provider: 'qa', model: 'qa' }) {
    const agent = {
      session: record.session, options,
      runMaintenance: job => job(), cancel() {}, whenIdle: async () => {},
      followup(message) {
        const turn = (record.events.findLast(event => event.type === 'turn/start')?.data.turn ?? 0) + 1;
        append(record, 'turn/start', { turn });
        append(record, 'user/message', message);
        append(record, 'turn/end', { turn });
      },
    };
    agents.set(record.session.id, agent);
    return agent;
  }
  const root = makeSession('source', []);
  if (!imported) append(root, 'request/header', { header: { config: { provider: 'qa', model: 'qa', reasoningEffort: 'max' } } });
  const originalImage = { type: 'image', attachment: { attachmentId: 'sha256:qa-image' } };
  const prompt = value => ({ id: `message-${value}`, role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: value }, structuredClone(originalImage),
  ] });
  const sourceAgent = agentFor(root);
  sourceAgent.followup(prompt('original'));
  sourceAgent.followup(prompt('later'));
  if (resumed) { root.live = false; agents.delete('source'); }
  async function start(options) {
    const parent = records.get(options.meta.parentSession);
    const cut = modern ? options.inheritedEventCount : options.meta.seedLength;
    assert.ok(Number.isSafeInteger(cut));
    assert.deepEqual(options.seed.slice(0, cut), parent.events.slice(0, cut));
    options.seed.forEach((event, seq) => assert.equal(event.seq, seq));
    // DSH 0.4 storage: a fork inherits exactly the prefix it shares, and the parent has stored it.
    if ('parentSource' in options) {
      assert.deepEqual(options.parentSource, { sessionId: parent.session.id, endSeq: cut });
      if (modern) assert.ok(cut <= (parent.persistedEventCount ?? parent.events.length), 'SESSION_FORK_PREFIX_NOT_PERSISTED');
    }
    creations.push(options);
    const record = makeSession(options.sessionId, structuredClone(options.seed), options.meta, options.inheritedEventCount);
    if (modern) {
      assert.equal(options.meta.isSeeded, true);
      assert.equal(options.meta.seedLength, undefined);
      // A seed longer than its inherited prefix marks the cut, once.
      assert.deepEqual([options.seed[cut].type, options.seed[cut].data], ['session/end-seed', { inherited: true }]);
      assert.ok(!options.seed.slice(cut + 1).some(event => event.type === 'session/end-seed'));
    }
    const agent = agentFor(record, options.agentOptions);
    // A durable inbox reconstructed from the rewound seed still contains
    // the old input. Setup must clear it before create publishes the agent.
    let pending = modern;
    agent.inbox = { clear() { pending = false; } };
    await options.setup?.({}, agent);
    assert.equal(pending, false, 'Inherited pending input must not auto-run');
    return { agent, async dispose() { records.delete(options.sessionId); agents.delete(options.sessionId); } };
  }
  const ctx = {
    get(name) { return this[name]; },
    effect(fn) { fn(); },
    webServer: { register(spec) { route = spec.handler; return () => {}; } },
    sessions: {
      get(id) { const record = records.get(id); return record?.live ? record.session : undefined; },
      flush: async () => {},
      prepare,
    },
    sessionData: !forkData ? sessionData : { ...sessionData,
      async create(sessionId, meta, history) {
        const data = { sessionId, meta, history };
        openData.add(data);
        return data;
      },
    },
    attachments,
    sessionPersistence: {},
    agentPresets,
    agentTeams,
    tokenMeter,
    llm,
    sessionTitle,
    agentDefaultModel: defaultSelection === undefined ? undefined : {
      currentSelection() { defaultReads++; return structuredClone(defaultSelection); },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{ sessionIds: [...records.keys()], attachSession: async id => attached.push(id) }],
    },
    sessionQuery: {
      listSessions: async () => [...records.values()].map(({ session }) => ({ header: session.header })),
      async readSession(id) {
        reads++;
        const record = records.get(id);
        if (!record) throw new Error('not found');
        return { [modern ? 'session' : 'header']: record.session.header, events: structuredClone(record.events),
          ...(modern ? { inheritedEventCount: record.session.inheritedEventCount, persistedEventCount: record.persistedEventCount } : {}) };
      },
    },
    agents: {
      get: id => agents.get(id),
      async resume({ resumeSessionId, agentOptions }) {
        resumes++;
        const record = records.get(resumeSessionId);
        record.live = true;
        return { agent: agentFor(record, agentOptions), async dispose() { record.live = false; agents.delete(resumeSessionId); } };
      },
      create: !forkData ? start : async () => {
        throw new Error('ctx.agents.create() starts an empty Session. Use ctx.agents.createFromData() to import or fork history.');
      },
      ...!forkData ? {} : { async createFromData(data, { mode, ...options }) {
        assert.ok(openData.delete(data), 'Data is handed over once');
        assert.equal(mode, 'create', 'Hosts before 0.4 announce any other mode as a resume');
        return start({ sessionId: data.sessionId, meta: data.meta, ...data.history, ...options });
      } },
    },
  };
  apply(ctx);
  async function request(method, body, id = 'source') {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    req.method = method;
    req.url = `/message-tree?sessionId=${encodeURIComponent(id)}`;
    let status, payload;
    await route(req, {
      writeHead(code) { status = code; },
      end(json) { payload = json === undefined ? undefined : JSON.parse(json); },
    });
    return { status, body: payload };
  }
  return { request, records, agents, creations, openData, attached, prompt, append, makeSession, agentFor,
    get reads() { return reads; }, get resumes() { return resumes; }, get defaultReads() { return defaultReads; } };
}

const defaultSelection = { provider: 'default-provider', model: 'default-model', reasoningEffort: 'high' };
for (const modern of [false, true]) {
  for (const state of ['cold', 'live', 'continued']) {
    test(`${modern ? 'modern' : 'legacy'} imported ${state} history resolves, mounts and records the configured default preset`, async () => {
      const resolved = [], mounted = [];
      const h = harness(modern, state === 'cold', { imported: true, defaultSelection, agentPresets: {
        async resolve(id) { resolved.push(id); return { id: id ?? 'configured-default' }; },
        async mount(agentCtx, id) { assert.ok(agentCtx); mounted.push(id); },
      } });
      if (state === 'continued') {
        h.append(h.records.get('source'), 'request/header', { header: { config: { provider: 'qa', model: 'qa' } } });
        h.agents.get('source').followup(h.prompt('native continuation'));
      }
      const source = h.records.get('source');
      const original = source.events.findLast(event => event.type === 'user/message');
      const turn = source.events.findLast(event => event.type === 'turn/start').data.turn;
      for (const action of ['edit', 'retry']) {
        const result = await h.request('POST', { action, sessionId: 'source', turn, eventSeq: original.seq,
          blockIndex: 0, text: 'edited with default preset' });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(h.records.get(result.body.sessionId).session.header.agentPreset, 'configured-default');
        assert.equal(h.creations.at(-1).meta.agentPreset, 'configured-default');
      }
      assert.deepEqual(resolved, [undefined, undefined], 'The service must choose its configured default');
      assert.deepEqual(mounted, ['configured-default', 'configured-default']);
      assert.equal(source.session.header.agentPreset, undefined, 'Do not rewrite the imported header');
    });
  }
}

for (const selected of [false, true]) {
  test(`a preset recorded in the ${selected ? 'selection event' : 'header'} takes precedence over the default`, async () => {
    const resolved = [], mounted = [];
    const h = harness(true, true, { agentPresets: {
      async resolve(id) { resolved.push(id); return { id: id ?? 'configured-default' }; },
      async mount(agentCtx, id) { assert.ok(agentCtx); mounted.push(id); },
    } });
    h.records.get('source').session.header.agentPreset = 'recorded-preset';
    if (selected) h.append(h.records.get('source'), 'agent-preset/selected', { agentPreset: 'selected-preset' });
    const expected = selected ? 'selected-preset' : 'recorded-preset';
    const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(resolved, [expected]);
    assert.deepEqual(mounted, [expected]);
    assert.equal(h.creations[0].meta.agentPreset, expected);
  });
}

for (const resumed of [false, true]) {
  for (const action of ['edit', 'retry']) {
    test(`imported ${resumed ? 'cold' : 'observed'} history: ${action} uses the host default without a live agent`, async () => {
      const h = harness(true, resumed, { imported: true, defaultSelection });
      h.agents.delete('source');
      const before = structuredClone(h.records.get('source').events);
      const result = await h.request('POST', { action, sessionId: 'source', eventSeq: 1, blockIndex: 0,
        text: 'edited import', turn: 1 });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(h.resumes, 1);
      assert.equal(h.defaultReads, 1);
      assert.equal(h.agents.has('source'), false, 'The temporary source agent is released');
      assert.deepEqual(h.creations[0].agentOptions, defaultSelection);
      const child = h.records.get(result.body.sessionId);
      assert.deepEqual(child.events.slice(0, 2).map(event => event.type), ['session/end-seed', 'message-tree/version'],
        'Editing the first imported turn has an empty inherited prefix');
      assert.equal(child.session.inheritedEventCount, 0);
      const message = child.events.findLast(event => event.type === 'user/message').data;
      assert.equal(message.content[0].text, action === 'edit' ? 'edited import' : 'original');
      assert.deepEqual(message.content[1], before[1].data.content[1]);
      assert.deepEqual(h.records.get('source').events, before);
      assert.deepEqual(h.attached, [child.session.id]);
      const tree = await h.request('GET', undefined, child.session.id);
      assert.equal(tree.status, 200, JSON.stringify(tree.body));
      assert.equal(tree.body.versions.length, 2);
      assert.equal(tree.body.versions.find(version => version.sessionId === child.session.id).targetTurn, 1);
    });
  }
}

test('imported live agent keeps its options instead of the host default', async () => {
  const h = harness(true, false, { imported: true, defaultSelection });
  const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(h.creations[0].agentOptions, { provider: 'qa', model: 'qa' });
  assert.equal(h.defaultReads, 0);
});

test('native cold history keeps its recorded route and controls instead of host defaults', async () => {
  const h = harness(true, true, { defaultSelection });
  const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(h.creations[0].agentOptions, { provider: 'qa', model: 'qa', reasoningEffort: 'max' });
  assert.equal(h.defaultReads, 0);
});

for (const selection of [undefined, { provider: '', model: '' }]) {
  test(`imported history rejects an ${selection ? 'empty' : 'unavailable'} default route before resuming`, async () => {
    const h = harness(true, true, { imported: true, defaultSelection: selection });
    const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
    assert.equal(result.status, 409);
    assert.match(result.body.error, /模型路由/);
    assert.equal(h.resumes, 0);
    assert.equal(h.creations.length, 0);
  });
}

for (const [host, modern, forkData] of [['legacy', false, false], ['modern', true, false], ['DSH 0.4', true, true]]) {
  for (const resumed of [false, true]) {
    test(`${host} ${resumed ? 'resumed' : 'live'}: edit preserves images and rewinds history`, async () => {
      const h = harness(modern, resumed, { forkData });
      const before = structuredClone(h.records.get('source').events);
      const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0, text: 'edited' });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.queuedTurns, 1);
      const childId = result.body.sessionId;
      const child = h.records.get(childId);
      const message = child.events.findLast(event => event.type === 'user/message').data;
      assert.equal(message.content[0].text, 'edited');
      assert.deepEqual(message.content[1], before[2].data.content[1]);
      assert.deepEqual(h.records.get('source').events, before, 'The original history remains unchanged');
      assert.equal(child.events.filter(event => event.type === 'user/message').length, 1);
      assert.equal(child.session.header.parentSession, 'source');
      assert.equal(modern ? child.session.inheritedEventCount : child.session.header.seedLength, 1);
      const marker = child.events[modern ? 2 : 1];
      assert.equal(marker.type, 'message-tree/version');
      assert.equal(marker.ignorable, true);
      assert.equal(h.openData.size, 0, 'Created data always reaches its agent');
      assert.deepEqual(h.attached, [childId]);
      assert.equal(h.creations[0].agentOptions.reasoningEffort, 'max');
      assert.equal(h.resumes, resumed ? 1 : 0);
      const tree = await h.request('GET', undefined, childId);
      assert.equal(tree.status, 200, JSON.stringify(tree.body));
      assert.equal(tree.body.versions.find(version => version.sessionId === childId).targetTurn, 1);
    });
  }

  test(`${host}: nested and repeated edits preserve the correct fork anchor`, async () => {
    const h = harness(modern, false, { forkData });
    const edited = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0, text: 'B' });
    const b = edited.body.sessionId;
    h.agents.get(b).followup(h.prompt('second turn on B'));
    const target = h.records.get(b).events.findLast(event => event.type === 'user/message');
    const later = await h.request('POST', { action: 'edit', sessionId: b, eventSeq: target.seq, blockIndex: 0, text: 'C' });
    assert.equal(later.status, 200, JSON.stringify(later.body));
    const c = later.body.sessionId;
    const tree = await h.request('GET', undefined, c);
    const version = tree.body.versions.find(entry => entry.sessionId === c);
    assert.equal(version.targetTurn, 2, 'Ignore the inherited turn-1 version marker');
    assert.equal(version.parentSessionId, b);
    const prefixLength = target.seq - 1;
    assert.deepEqual(h.creations.at(-1).parentSource, { sessionId: b, endSeq: prefixLength });
    const parent = h.records.get(b);
    parent.live = false;
    parent.persistedEventCount = prefixLength - 1;
    const retried = await h.request('POST', { action: 'retry', sessionId: c, turn: 2, stopPrevious: true });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    const repeated = h.creations.at(-1);
    // A parent stored short of the cut cannot share it: the version then stores its own complete copy.
    assert.deepEqual(repeated.parentSource, modern ? undefined : { sessionId: b, endSeq: prefixLength });
    assert.deepEqual(repeated.seed.slice(0, prefixLength), parent.events.slice(0, prefixLength));
    assert.equal(repeated.seed.length, prefixLength + (modern ? 2 : 1));
    assert.equal(repeated.seed.at(-1).data.sessionId, retried.body.sessionId);
    const d = h.records.get(retried.body.sessionId);
    assert.equal(d.session.header.parentSession, b, 'Repeated turn-2 versions are siblings');
    assert.equal(d.events.findLast(event => event.type === 'user/message').data.content[0].text, 'C');
  });
}

test('versions made up to 1.8.1, which counted their marker as inherited, keep their place in the tree and can be edited', async () => {
  for (const forkData of [false, true]) {
    const h = harness(true, false, { forkData });
    const edited = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0, text: 'B' });
    const id = edited.body.sessionId;
    const { session, events: [request, endSeed, marker, ...turns] } = h.records.get(id);
    // The former layout: the prefix, the marker, then the end-seed event DSH appended itself.
    const events = [request, marker, endSeed, ...turns].map((event, seq) => structuredClone({ ...event, seq }));
    const old = h.makeSession(id, events, session.header, 2);
    h.agentFor(old).followup(h.prompt('second turn on B'));
    const versionOf = async (of, from = of) => {
      const { body } = await h.request('GET', undefined, from);
      const version = body.versions.find(candidate => candidate.sessionId === of);
      return [version.targetTurn, version.parentSessionId, version.deleted === true];
    };
    assert.deepEqual(await versionOf(id), [1, 'source', false]);
    const second = old.events.findLast(event => event.type === 'user/message');
    const nested = await h.request('POST', { action: 'edit', sessionId: id, eventSeq: second.seq, blockIndex: 0, text: 'C' });
    assert.equal(nested.status, 200, JSON.stringify(nested.body));
    assert.deepEqual(await versionOf(nested.body.sessionId), [2, id, false]);
    const sibling = await h.request('POST', { action: 'retry', sessionId: id, turn: 1 });
    assert.equal(sibling.status, 200, JSON.stringify(sibling.body));
    assert.deepEqual(await versionOf(sibling.body.sessionId), [1, 'source', false]);
    // Its descendant's log still names it, and its own parent, after it is deleted.
    h.records.delete(id);
    h.agents.delete(id);
    assert.deepEqual(await versionOf(id, nested.body.sessionId), [1, 'source', true]);
  }
});

for (const enabled of [false, true]) {
  test(`edit and retry carry the source's Team mode (${enabled ? 'on' : 'off'}) into the branch before its turn`, async () => {
    let h;
    const mode = agent => {
      const { events, session } = h.records.get(agent.session.id);
      return events.findLast(event => event.type === 'team/mode' && event.seq >= session.inheritedEventCount)?.data.enabled === true;
    };
    h = harness(true, false, { agentTeams: {
      isEnabled: mode,
      async setEnabled(agent, value) {
        assert.notEqual(agent.session.id, 'source', 'The original log is never written');
        if (mode(agent) !== value) h.append(h.records.get(agent.session.id), 'team/mode', { enabled: value });
      },
    } });
    const source = h.records.get('source');
    h.append(source, 'team/mode', { enabled });
    h.agents.get('source').followup(h.prompt('third'));
    const before = structuredClone(source.events);
    const third = source.events.findLast(event => event.type === 'user/message');
    for (const body of [{ action: 'edit', eventSeq: third.seq, blockIndex: 0, text: 'edited third' }, { action: 'retry', turn: 3 }]) {
      const result = await h.request('POST', { sessionId: 'source', ...body });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      const child = h.records.get(result.body.sessionId);
      assert.ok(child.events.slice(0, child.session.inheritedEventCount).some(event => event.type === 'team/mode'));
      assert.equal(mode(h.agents.get(result.body.sessionId)), enabled);
      assert.deepEqual(child.events.slice(child.session.inheritedEventCount).map(event => event.type),
        ['session/end-seed', 'message-tree/version', ...enabled ? ['team/mode'] : [], 'turn/start', 'user/message', 'turn/end']);
    }
    assert.deepEqual(source.events, before);
  });
}

test('Team mode is not read from subagent sources or hosts without the mode API', async () => {
  const unowned = { isEnabled() { throw new Error('agent has no active runtime owner'); }, setEnabled() { throw new Error('unreachable'); } };
  for (const [agentTeams, origin] of [[{}, undefined], [unowned, 'subagent']]) {
    const h = harness(true, false, { agentTeams });
    h.records.get('source').session.header.origin = origin;
    const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
});

// A long conversation compacts itself: once inside turn 2 (part of the prefix a
// turn-3 version inherits) and once inside turn 3 (cut off with that turn).
function compactedHarness(measured, { window = 1000, maxTokens, failInfo = false, sessionData } = {}) {
  const prepared = [];
  const measuredDrafts = [];
  const h = harness(true, false, {
    sessionData,
    forkData: sessionData !== undefined,
    // DSH 0.2.3-alpha.4 and later construct a Session over Session data.
    prepare: sessionData === undefined
      ? (id, options) => { const draft = { id, ...structuredClone(options) }; prepared.push(draft); return draft; }
      : (data, options) => { const draft = { data, options }; prepared.push(draft); return draft; },
    tokenMeter: {
      measure(draft) { measuredDrafts.push(draft); return { totalTokens: measured }; },
      estimateMessage: message => message.content.filter(block => block.type === 'text').reduce((sum, block) => sum + block.text.length, 0),
    },
    llm: { async resolveModelInfo(provider, model) {
      if (failInfo) throw new Error('model catalog offline');
      assert.deepEqual([provider, model], ['qa', 'qa']);
      return { provider, id: model, context: { contextWindow: window }, defaultMaxTokens: 100 };
    } },
  });
  const source = h.records.get('source');
  if (maxTokens !== undefined) source.events[0].data.header.config.maxTokens = maxTokens;
  const compact = turn => {
    h.append(source, 'compaction/start', { turn });
    h.append(source, 'compaction/summary', { summary: [{ type: 'text', text: `summary ${turn}` }] });
    h.append(source, 'user/message', { id: `checkpoint-${turn}`, role: 'user', source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `checkpoint ${turn}` }], surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } });
    h.append(source, 'compaction/end', { turn });
  };
  // The harness's turns are [turn/start, user/message, turn/end]: reopen turn 2
  // to put its compaction inside, then add turn 3 with its own.
  const turnTwoEnd = source.events.pop();
  compact(2);
  h.append(source, 'turn/end', turnTwoEnd.data);
  h.append(source, 'turn/start', { turn: 3 });
  h.append(source, 'user/message', h.prompt('third'));
  compact(3);
  h.append(source, 'turn/end', { turn: 3 });
  return { h, source, prepared, measuredDrafts };
}

const turnThree = source => source.events.findLast(event => event.type === 'user/message' && event.data.source.kind === 'user');

for (const action of ['edit', 'retry']) {
  test(`${action}: a version whose history and prompt exceed the model window is refused before any session exists`, async () => {
    const { h, source, prepared, measuredDrafts } = compactedHarness(1000, { window: 1000 });
    const before = structuredClone(source.events);
    const result = await h.request('POST', { action, sessionId: 'source', turn: 3, eventSeq: turnThree(source).seq,
      blockIndex: 0, text: 'edited third' });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.code, 'context-window');
    // 1000 inherited tokens plus the queued prompt, against the 1000-token window
    // the message names.
    assert.equal(result.body.tokens, 1000 + (action === 'edit' ? 'edited third' : 'third').length);
    assert.equal(result.body.window, 1000);
    assert.match(result.body.error, /上下文窗口/);
    assert.equal(h.creations.length, 0, 'Nothing is created, so nothing is left in the sidebar');
    assert.deepEqual([...h.records.keys()], ['source']);
    assert.deepEqual(h.attached, []);
    assert.deepEqual(source.events, before);
    // The measured draft is exactly the seed a version would inherit: the
    // turn-2 compaction is part of it, the turn-3 compaction is not.
    assert.equal(prepared.length, 1);
    assert.equal(measuredDrafts[0], prepared[0]);
    const startOfThree = before.findLast(event => event.type === 'turn/start').seq;
    const seed = prepared[0].seed;
    assert.deepEqual(seed.slice(0, startOfThree), before.slice(0, startOfThree));
    assert.deepEqual(seed.slice(startOfThree).map(event => event.type), ['session/end-seed', 'message-tree/version']);
    assert.deepEqual(seed.filter(event => event.type === 'compaction/start').map(event => event.data.turn), [2]);
    assert.equal(prepared[0].inheritedEventCount, startOfThree);
    assert.equal(prepared[0].meta.isSeeded, true);
    assert.equal(prepared[0].meta.parentSession, 'source');
  });
}

test('on Session-data hosts the version is measured over data that is never stored', async () => {
  const stateReads = [];
  const sessionData = {
    getState(view, key) { stateReads.push([view, key]); return { value: key }; },
    getStates(view, keys) { stateReads.push([view, keys]); return { states: {} }; },
  };
  for (const [measured, status] of [[1000, 409], [700, 200]]) {
    const { h, source, prepared, measuredDrafts } = compactedHarness(measured, { window: 1000, sessionData });
    source.session.header.version = 4;
    const before = structuredClone(source.events);
    const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: turnThree(source).seq,
      blockIndex: 0, text: 'edited third' });
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.equal(prepared.length, 1);
    assert.equal(measuredDrafts[0], prepared[0]);
    const { data, options } = prepared[0];
    assert.deepEqual(options, { mode: 'create' });
    const startOfThree = before.findLast(event => event.type === 'turn/start').seq;
    const seed = data.snapshotEvents();
    assert.deepEqual(seed.slice(0, startOfThree), before.slice(0, startOfThree));
    assert.deepEqual(seed.slice(startOfThree).map(event => event.type), ['session/end-seed', 'message-tree/version']);
    assert.equal(data.seq, seed.length);
    assert.equal(data.inheritedEventCount, startOfThree);
    assert.equal(data.isEmpty, false);
    assert.match(data.header.id, /^session-/);
    assert.notEqual(data.header.id, result.body.sessionId);
    assert.equal(data.header.version, 4, 'The header keeps the source session format');
    assert.equal(data.header.isSeeded, true);
    assert.equal(data.header.parentSession, 'source');
    assert.equal(data.header.cwd, '/qa');
    assert.ok(Object.isFrozen(data.header));
    // A Session constructed over it can append, and its states fold through
    // the host service on the one read-only view.
    data.append([{ type: 'compaction/start', seq: seed.length, time: 1, data: { turn: 3 } }]);
    const view = data.readonlyView();
    assert.equal(view, data.readonlyView());
    assert.equal(view.seq, seed.length + 1);
    assert.equal(view.eventAt(seed.length).type, 'compaction/start');
    assert.equal((await view.readEvents()).length, seed.length + 1);
    assert.deepEqual(data.getState('requestHeader'), { value: 'requestHeader' });
    assert.equal(stateReads.at(-1)[0], data);
    await assert.rejects(data.fork('child', { at: 0 }));
    if (status === 409) {
      assert.equal(result.body.code, 'context-window');
      assert.equal(h.creations.length, 0);
      assert.equal(h.openData.size, 0, 'Measuring must not store a session');
      assert.deepEqual([...h.records.keys()], ['source']);
    } else {
      assert.equal(h.creations.length, 1);
      assert.deepEqual(h.creations[0].seed.slice(0, startOfThree), seed.slice(0, startOfThree));
      assert.equal(h.creations[0].seed.length, seed.length);
      assert.equal(h.creations[0].inheritedEventCount, data.inheritedEventCount);
    }
  }
});

test('a version that fits after DSH compacts it is created from the measured seed', async () => {
  const { h, source, prepared } = compactedHarness(700, { window: 1000 });
  const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: turnThree(source).seq,
    blockIndex: 0, text: 'edited third' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(h.creations[0].seed, prepared[0].seed);
  assert.equal(h.creations[0].inheritedEventCount, prepared[0].inheritedEventCount);
  assert.notEqual(prepared[0].id, result.body.sessionId, 'The measured draft never takes the version id');
});

test('the output a request reserves is not counted: DSH compacts a version below the window at its first step', async () => {
  // 700 + 'third' lies between the window minus the 400-token output cap and the window.
  let { h } = compactedHarness(700, { window: 1000, maxTokens: 400 });
  let result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 3 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(h.creations.length, 1);
  // Exactly the window still fits; one token more is refused.
  ({ h } = compactedHarness(1000 - 'third'.length, { window: 1000, maxTokens: 400 }));
  result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 3 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  ({ h } = compactedHarness(1001 - 'third'.length, { window: 1000, maxTokens: 400 }));
  result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 3 });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.deepEqual([result.body.tokens, result.body.window], [1001, 1000]);
});

for (const action of ['edit', 'retry']) {
  test(`${action} with stop-on-edit: a refusal cancels no running reply, and a fitting version is measured once`, async () => {
    for (const measured of [1000, 700]) {
      const { h, source, measuredDrafts } = compactedHarness(measured, { window: 1000 });
      const cancelled = [];
      h.agents.get('source').cancel = (reason, options) => cancelled.push({ reason, options });
      const result = await h.request('POST', { action, sessionId: 'source', turn: 3, eventSeq: turnThree(source).seq,
        blockIndex: 0, text: 'edited third', stopPrevious: true });
      if (measured === 1000) {
        assert.equal(result.status, 409, JSON.stringify(result.body));
        assert.deepEqual(cancelled, [], 'The reply the refused edit would have replaced keeps running');
        assert.equal(h.creations.length, 0);
      } else {
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.deepEqual(cancelled, [{ reason: { kind: 'user' }, options: { keepInbox: true } }],
          'Stopping the superseded reply preserves the source inbox');
        assert.equal(measuredDrafts.length, 1, 'A long history is not measured twice');
      }
    }
  });
}

test('without stop-on-edit the version is measured once, on the creation path', async () => {
  const { h, measuredDrafts } = compactedHarness(700, { window: 1000 });
  const plain = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 3 });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(measuredDrafts.length, 1);
});

test('an unavailable measurement never blocks a version', async () => {
  const { h, source } = compactedHarness(5000, { failInfo: true });
  const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: turnThree(source).seq,
    blockIndex: 0, text: 'edited third' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
});

test('Sidechat and subagent children are never versions: not in the tree, not stopped by an edit, and roots of their own edits', async () => {
  const h = harness(true);
  const edited = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0, text: 'B' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const branch = edited.body.sessionId;
  // DSH 0.2.3-alpha.3 `/side` forks a seeded child with origin 'side'.
  const source = h.records.get('source');
  for (const [id, origin] of [['side-chat', 'side'], ['helper', 'subagent']]) {
    const record = h.makeSession(id, structuredClone(source.events), { parentSession: branch, origin, isSeeded: true }, source.events.length);
    const agent = h.agentFor(record);
    agent.cancel = () => { throw new Error(`${id} must not be stopped by an edit of its parent's conversation`); };
  }
  const tree = await h.request('GET', undefined, branch);
  assert.equal(tree.status, 200, JSON.stringify(tree.body));
  assert.deepEqual(tree.body.versions.map(version => version.sessionId).sort(), [branch, 'source'].sort());
  const retried = await h.request('POST', { action: 'retry', sessionId: branch, turn: 1, stopPrevious: true });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  // Editing inside the side chat makes it the root of a family of its own.
  const sideUser = h.records.get('side-chat').events.findLast(event => event.type === 'user/message');
  const sideEdit = await h.request('POST', { action: 'edit', sessionId: 'side-chat', eventSeq: sideUser.seq, blockIndex: 0, text: 'side edit' });
  assert.equal(sideEdit.status, 200, JSON.stringify(sideEdit.body));
  assert.equal(h.records.get(sideEdit.body.sessionId).session.header.parentSession, 'side-chat');
  const sideTree = await h.request('GET', undefined, sideEdit.body.sessionId);
  const versions = sideTree.body.versions;
  assert.deepEqual(versions.map(version => version.sessionId).sort(), ['side-chat', sideEdit.body.sessionId].sort());
  const sideRoot = versions.find(version => version.sessionId === 'side-chat');
  assert.equal(sideRoot.parentSessionId, undefined, 'The side chat is drawn as its family\'s original');
  assert.equal(versions.find(version => version.sessionId === sideEdit.body.sessionId).targetTurn, 2);
  const familyOfSource = await h.request('GET', undefined, 'source');
  assert.ok(!familyOfSource.body.versions.some(version => version.sessionId === sideEdit.body.sessionId));
});

test('a version takes the name the user gave its parent after the point it branches from', async () => {
  const renamed = [];
  const h = harness(true, false, { sessionTitle: { rename(session, title) { renamed.push([session.id, title]); } } });
  const source = h.records.get('source');
  const title = (text, kind) => h.append(source, 'session/title', { title: text, messageSeqs: [], source: { kind } });
  // A title inside the inherited prefix is already the version's own.
  source.events.splice(1, 0, { seq: 1, type: 'session/title', data: { title: 'Inherited', messageSeqs: [], source: { kind: 'user' } } });
  source.events.forEach((event, seq) => { event.seq = seq; });
  let result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(renamed, []);
  title('Automatic later title', 'provider');
  result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
  assert.deepEqual(renamed, [], 'Automatic titles describe the later conversation and stay with it');
  title('Family name', 'user');
  for (const body of [{ action: 'retry', turn: 1 }, { action: 'edit', eventSeq: 3, blockIndex: 0, text: 'edited' }]) {
    result = await h.request('POST', { sessionId: 'source', ...body });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(renamed.at(-1), [result.body.sessionId, 'Family name']);
  }
  assert.equal(renamed.length, 2);
});

test('a refused carried title never fails the version', async () => {
  const h = harness(true, false, { sessionTitle: { rename() { throw new Error('title service disposed'); } } });
  h.append(h.records.get('source'), 'session/title', { title: 'Family name', messageSeqs: [], source: { kind: 'user' } });
  const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 2 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
});

test('tree cache sees new live events without re-snapshotting an unchanged log', async () => {
  const h = harness(true);
  await h.request('GET');
  const source = h.records.get('source').session;
  const calls = source.snapshotCalls;
  await h.request('GET');
  assert.equal(source.snapshotCalls, calls);
  h.agents.get('source').followup(h.prompt('third'));
  const tree = await h.request('GET');
  assert.equal(tree.body.versions[0].turns.length, 3);
});

test('tree cache refreshes cold logs even though the creation timestamp is unchanged', async () => {
  const h = harness(true, true);
  await h.request('GET');
  const record = h.records.get('source');
  h.append(record, 'turn/start', { turn: 3 });
  h.append(record, 'user/message', h.prompt('cold third'));
  h.append(record, 'turn/end', { turn: 3 });
  const tree = await h.request('GET');
  assert.equal(tree.body.versions[0].turns.length, 3);
});

test('unreadable live history returns an actionable error without creating a branch', async () => {
  const h = harness(true);
  h.records.get('source').session.snapshotEvents = () => undefined;
  const result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 1 });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /snapshotEvents\(\)/);
  assert.equal(h.creations.length, 0);
});

// Issue #17: an edit may remove, keep and add images, and edit an image-only message.
function imageHarness({ limit = 20, modalities = ['text', 'image'], refuse } = {}) {
  const admitted = [];
  const h = harness(true, false, {
    attachments: {
      imageLimits: { maxImagesPerMessage: limit },
      async admitPromptContent(parts) {
        admitted.push(structuredClone(parts));
        if (refuse) throw Object.assign(new Error('Image exceeds the configured byte limit.'), { name: 'AttachmentError', code: refuse });
        return parts.map((part, index) => ({ type: 'image', attachment: { attachmentId: `sha256:new-${index}`, name: part.name } }));
      },
    },
    llm: { async resolveModelInfo(provider, model) { return { provider, id: model, inputModalities: modalities }; } },
  });
  const source = h.records.get('source');
  // An image-only prompt after the two text-and-image turns.
  h.agents.get('source').followup({ id: 'image-only', role: 'user', source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId: 'sha256:only' } }] });
  const queued = id => h.records.get(id).events.findLast(event => event.type === 'user/message').data.content;
  return { h, source, admitted, queued, imageOnlySeq: source.events.findLast(event => event.type === 'user/message').seq };
}
const newImage = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'added.png' };

test('an edit removes, keeps and adds images in the order the composer sends them', async () => {
  const { h, source, admitted, queued } = imageHarness();
  const before = structuredClone(source.events);
  const original = source.events[2].data.content;
  let result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0,
    text: 'edited', attachments: [{ keep: 1 }, newImage] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  // Only the new image goes through admission; the kept one is the message's own reference.
  assert.deepEqual(admitted, [[newImage]]);
  assert.deepEqual(queued(result.body.sessionId), [{ type: 'text', text: 'edited' }, original[1],
    { type: 'image', attachment: { attachmentId: 'sha256:new-0', name: 'added.png' } }]);
  result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0,
    text: 'no images', attachments: [] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(queued(result.body.sessionId), [{ type: 'text', text: 'no images' }]);
  // Clearing the text of a message with an image sends the image alone.
  result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0, text: '  ' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(queued(result.body.sessionId), [original[1]]);
  // The tree shows that version by its image, not by text it no longer has.
  const tree = await h.request('GET', undefined, result.body.sessionId);
  assert.equal(tree.status, 200, JSON.stringify(tree.body));
  const cleared = tree.body.versions.find(version => version.sessionId === result.body.sessionId);
  assert.deepEqual([cleared.before, cleared.after], ['original', '']);
  assert.deepEqual(cleared.turns.find(turn => turn.turn === 1), { turn: 1, text: '', images: 1, time: cleared.turns[0].time });
  const root = tree.body.versions.find(version => version.sessionId === 'source');
  assert.equal(root.turns.find(turn => turn.turn === 1).images, 1);
  assert.equal('images' in root.turns.find(turn => turn.turn === 2), true);
  assert.equal(admitted.length, 1);
  assert.deepEqual(source.events, before);
});

test('an image-only message can be edited, captioned and retried', async () => {
  const { h, admitted, queued, imageOnlySeq } = imageHarness();
  const only = { type: 'image', attachment: { attachmentId: 'sha256:only' } };
  let result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: imageOnlySeq, text: 'caption' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(queued(result.body.sessionId), [only, { type: 'text', text: 'caption' }]);
  const child = h.records.get(result.body.sessionId);
  const marker = child.events.find(event => event.type === 'message-tree/version' && event.data.sessionId === result.body.sessionId);
  assert.deepEqual([marker.data.effect.before, marker.data.effect.after], ['', 'caption']);
  result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: imageOnlySeq, text: '',
    attachments: [newImage] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(queued(result.body.sessionId), [{ type: 'image', attachment: { attachmentId: 'sha256:new-0', name: 'added.png' } }]);
  assert.equal(admitted.length, 1);
  result = await h.request('POST', { action: 'retry', sessionId: 'source', turn: 3 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(queued(result.body.sessionId), [only]);
});

test('malformed attachment edits are rejected before anything is stored, stopped or created', async () => {
  const { h, admitted, imageOnlySeq } = imageHarness();
  const cancelled = [];
  h.agents.get('source').cancel = reason => cancelled.push(reason);
  for (const body of [
    { eventSeq: 2, blockIndex: 0, text: '', attachments: [] },
    { eventSeq: 2, blockIndex: 0, text: 'x', attachments: [{ keep: 0 }, newImage] },
    { eventSeq: 2, blockIndex: 0, text: 'x', attachments: [{ keep: 1 }, { keep: 1 }, newImage] },
    { eventSeq: 2, blockIndex: 0, text: 'x', attachments: [{ type: 'image', data: 'AAAA' }] },
    { eventSeq: 2, blockIndex: 0, text: 'x', attachments: 'all' },
    { eventSeq: 2, text: 'x', attachments: [newImage] },
    { eventSeq: imageOnlySeq, text: ' ', attachments: [] },
  ]) {
    const result = await h.request('POST', { action: 'edit', sessionId: 'source', stopPrevious: true, ...body });
    assert.equal(result.status, 400, JSON.stringify([body, result.body]));
  }
  assert.deepEqual(admitted, []);
  assert.deepEqual(cancelled, []);
  assert.equal(h.creations.length, 0);
});

test('a refused new image is explained, cancels no reply and creates nothing', async () => {
  for (const [options, reason, limit] of [
    [{ limit: 1 }, 'TOO_MANY_IMAGES', 1],
    [{ modalities: ['text'] }, 'MODEL_DOES_NOT_SUPPORT_IMAGES', undefined],
    [{ refuse: 'IMAGE_TOO_LARGE' }, 'IMAGE_TOO_LARGE', undefined],
  ]) {
    const { h, admitted } = imageHarness(options);
    const cancelled = [];
    h.agents.get('source').cancel = cause => cancelled.push(cause);
    const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0,
      text: 'edited', attachments: [{ keep: 1 }, newImage], stopPrevious: true });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.code, 'attachment');
    assert.equal(result.body.reason, reason);
    assert.equal(result.body.limit, limit);
    assert.equal(admitted.length, reason === 'IMAGE_TOO_LARGE' ? 1 : 0, 'Nothing is stored before the request is known to be allowed');
    assert.deepEqual(cancelled, []);
    assert.equal(h.creations.length, 0);
  }
  // Removing images never meets the image limit.
  const { h } = imageHarness({ limit: 0 });
  const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 2, blockIndex: 0, text: 'x', attachments: [{ keep: 1 }] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
});

test('invalid edit targets are rejected without creating a branch', async () => {
  const h = harness(true);
  const result = await h.request('POST', { action: 'edit', sessionId: 'source', eventSeq: 0, blockIndex: 0, text: 'bad' });
  assert.equal(result.status, 409);
  assert.equal(h.creations.length, 0);
});

test('activate unarchives through workspaceRegistry.unarchiveSession', async () => {
  let route;
  const calls = [];
  const registry = {
    archivedSessionIds: ['source'],
    async unarchiveSession(id) {
      calls.push(id);
      this.archivedSessionIds = this.archivedSessionIds.filter((existing) => existing !== id);
    },
    enqueueOperation() { throw new Error('private archive write must not run when unarchiveSession exists'); },
  };
  apply({
    get(name) { return this[name]; },
    effect(fn) { fn(); },
    webServer: { register(spec) { route = spec.handler; return () => {}; } },
    workspaceRegistry: registry,
  });
  const req = Readable.from([JSON.stringify({ action: 'activate', sessionId: 'source' })]);
  req.method = 'POST';
  req.url = '/message-tree';
  let status;
  let payload;
  await route(req, {
    writeHead(code) { status = code; },
    end(json) { payload = json === undefined ? undefined : JSON.parse(json); },
  });
  assert.equal(status, 200, JSON.stringify(payload));
  assert.deepEqual(payload, { unarchived: true });
  assert.deepEqual(calls, ['source']);

  const again = Readable.from([JSON.stringify({ action: 'activate', sessionId: 'source' })]);
  again.method = 'POST';
  again.url = '/message-tree';
  let second;
  await route(again, {
    writeHead() {},
    end(json) { second = JSON.parse(json); },
  });
  assert.deepEqual(second, { unarchived: false });
  assert.deepEqual(calls, ['source']);
});
