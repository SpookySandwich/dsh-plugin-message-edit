/** Normalize DSH's live sessions and query snapshots at the host boundary. */
export function sessionEvents(session) {
  const events = typeof session?.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : session?.events;
  if (!Array.isArray(events)) {
    throw new Error('无法读取 DSH 会话历史：需要 snapshotEvents() 或 events 数组，请检查插件与 DSH 的版本兼容性。');
  }
  return events;
}

/** Read the append-only log length without materializing a modern live log. */
export function sessionEventCount(session) {
  return typeof session?.snapshotEvents === 'function' && Number.isSafeInteger(session.seq) && session.seq >= 0
    ? session.seq
    : sessionEvents(session).length;
}

/** One stable snapshot for all planning, ancestry, and seed reads in an operation. */
export function sessionRecord(session) {
  const events = sessionEvents(session);
  const header = session.header ?? session.session;
  if (!header || typeof header.id !== 'string') throw new Error('无法读取 DSH 会话头：缺少会话标识。');
  const inheritedEventCount = session.inheritedEventCount ?? header.seedLength
    ?? (header.isSeeded === true ? undefined : 0);
  if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0 || inheritedEventCount > events.length) {
    throw new Error(`会话 ${header.id} 的继承事件边界无效，无法安全创建分支。`);
  }
  const persistedEventCount = session.persistedEventCount ?? events.length;
  if (!Number.isSafeInteger(persistedEventCount) || persistedEventCount < 0 || persistedEventCount > events.length) {
    throw new Error(`会话 ${header.id} 的持久化事件边界无效，无法安全创建分支。`);
  }
  return { id: header.id, header, events, inheritedEventCount, persistedEventCount };
}

/** DSH moved the inherited cut from header.seedLength to a creation option. */
export function branchSeedOptions(source, inheritedEventCount) {
  return typeof source.header.isSeeded === 'boolean'
    ? { inheritedEventCount, meta: { isSeeded: true } }
    : { meta: { seedLength: inheritedEventCount } };
}

/**
 * Session data held in memory only, as DSH's own array data holds it.
 *
 * From DSH 0.2.3-alpha.4 a Session is constructed over Session data, and the
 * host's `sessionData.create` stores what it creates. A branch is measured
 * before it exists, so its data must never reach storage: this keeps the seed
 * here and reads derived states through the host's `sessionData` service.
 */
class UnstoredSessionData {
  #events;
  #service;
  #view;

  constructor(header, events, inheritedEventCount, service) {
    this.header = header;
    this.inheritedEventCount = inheritedEventCount;
    this.#events = [...events];
    this.#service = service;
  }

  get seq() { return this.#events.length; }
  get isEmpty() { return this.#events.length === 0; }
  eventAt(seq) { return this.#events[seq]; }
  snapshotEvents(fromSeq = 0, toSeqExclusive = this.#events.length) {
    return Object.freeze(this.#events.slice(fromSeq, toSeqExclusive));
  }
  async readEvents(fromSeq, toSeqExclusive) { return this.snapshotEvents(fromSeq, toSeqExclusive); }
  getState(key) { return this.#service.getState(this, key); }
  getStates(keys) { return this.#service.getStates(this, keys); }
  async fork() { throw new Error('未存储的会话数据不能分叉。'); }
  append(events) { this.#events.push(...events); }
  async flush() {}
  async close() {}

  /** The same read-only view on every call, seeing later appends, as DSH's array data gives. */
  readonlyView() {
    const data = this;
    return this.#view ??= Object.freeze({
      get header() { return data.header; },
      get inheritedEventCount() { return data.inheritedEventCount; },
      get seq() { return data.seq; },
      get isEmpty() { return data.isEmpty; },
      eventAt: (seq) => data.eventAt(seq),
      snapshotEvents: (fromSeq, toSeqExclusive) => data.snapshotEvents(fromSeq, toSeqExclusive),
      readEvents: (fromSeq, toSeqExclusive) => data.readEvents(fromSeq, toSeqExclusive),
      getState: (key) => data.getState(key),
      getStates: (keys) => data.getStates(keys),
      fork: () => data.fork(),
    });
  }
}

/**
 * Construct a Session that is never stored, entered or announced, to measure
 * a branch before creating it. DSH up to 0.2.3-alpha.3 prepares one from a
 * seed; later hosts construct it over Session data, kept in memory here.
 * @param formatVersion - the session format version of the source's header.
 */
export function prepareUnstoredSession(ctx, id, { seed, meta, inheritedEventCount, formatVersion }) {
  const service = ctx.get('sessionData');
  if (typeof service?.create !== 'function') {
    return ctx.sessions.prepare(id, { seed, meta,
      ...inheritedEventCount === undefined ? {} : { inheritedEventCount } });
  }
  const header = Object.freeze({
    ...formatVersion === undefined ? {} : { version: formatVersion },
    id,
    createdAt: Date.now(),
    ...meta,
    isSeeded: meta.isSeeded === true,
  });
  const data = new UnstoredSessionData(header, seed, inheritedEventCount ?? 0, service);
  return ctx.sessions.prepare(data, { mode: 'create' });
}

/** Read through the host's restored-session observation API, releasing its lease. */
export async function readSessionRecord(ctx, sessionId) {
  const live = ctx.sessions.get(sessionId);
  if (live !== undefined) return sessionRecord(live);
  if (typeof ctx.sessionQuery.observeSession === 'function') {
    const observation = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' });
    try {
      return sessionRecord(observation);
    } finally {
      observation[Symbol.dispose]();
    }
  }
  return sessionRecord(await ctx.sessionQuery.readSession(sessionId));
}
