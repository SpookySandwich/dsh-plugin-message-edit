import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createLocale } from './fixtures/locale-runtime.mjs';

const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const photo = id => ({ type: 'image', attachment: { id, attachmentId: `sha256:${id}`, name: `${id}.png`, mediaType: 'image/png' } });
const text = value => ({ type: 'text', text: value });

// Run the shipped bundle and capture the component through its actual slot
// registration. React and the DOM are real; the host services/gallery are test
// doubles. This tests delegation and UI transitions, not DSH's image loader.
async function mount(t, content, renderMessageImages, options = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'https://message-edit.test/',
  });
  dom.window.localStorage.setItem('dsh-plugin-message-tree:style', options.style ?? 'chatgpt');
  if (options.prefs) dom.window.localStorage.setItem('dsh-plugin-message-tree:prefs', JSON.stringify(options.prefs));
  if (options.activePath) dom.window.localStorage.setItem('dsh-plugin-message-tree:active-path', JSON.stringify(options.activePath));
  dom.window.fetch = options.fetch ?? (async () => ({ ok: true, json: async () => ({ versions: options.versions ?? [] }) }));
  const previous = new Map();
  const browserErrors = [];
  dom.window.addEventListener('error', event => browserErrors.push(event.error || event.message));
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // React DOM detects browser input support at import time.
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root'));
  let unmounted = false;
  const disposers = [];
  t.after(async () => {
    if (!unmounted) await act(async () => root.unmount());
    for (const dispose of disposers.reverse()) dispose();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    assert.deepEqual(browserErrors, [], 'Browser event handlers must not throw');
  });
  let component, versionsView;
  const slots = {
    inject(_name, register) { register(); },
    register(spec, view) {
      if (spec.name === 'conversation.chat.node' && spec.key === 'user') component = view;
      if (spec.name === 'conversation.view') versionsView = view;
      return () => {};
    },
  };
  let plugin;
  dom.window.__ModuleLoader__ = {
    load({ id, factory }) {
      assert.equal(id, 'dsh-plugin-message-edit');
      plugin = factory(name => {
        assert.equal(name, 'react');
        return React;
      });
    },
  };
  runInNewContext(bundle, {
    window: dom.window, document: dom.window.document, console,
    setTimeout, clearTimeout,
    // The Versions graph animates its cards; a timer stands in for frames.
    requestAnimationFrame: callback => setTimeout(() => callback(Date.now()), 16), cancelAnimationFrame: clearTimeout,
  }, { filename: 'lib/client.js' });
  plugin.apply({
    get(name) { return name === 'slots' ? slots : name === 'sessions' ? {
      list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: Object.fromEntries(
        ['session-test', ...(options.versions ?? []).map(version => version.sessionId)].map(id => [id, { id, ...options.rows?.[id] }])) }) },
    } : name === 'uiWorkspace' ? { openSession: options.open ?? (() => {}) } : name === 'locale' ? options.locale : undefined; },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
  });
  assert.equal(typeof component, 'function', 'The user-message slot must register');
  const props = {
    sessionId: 'session-test',
    node: { data: { content, seq: 2 }, location: { turn: { turn: 1 } } },
    renderMessageImages,
    ...options.props,
  };
  if (options.view === 'versions') {
    assert.equal(typeof versionsView, 'function', 'The Versions view must register');
    await act(async () => root.render(React.createElement(versionsView, { sessionId: 'session-test' })));
    return dom.window.document;
  }
  await act(async () => root.render(React.createElement(component, props)));
  if (options.controls) Object.assign(options.controls, {
    async render(next) { Object.assign(props, next); await act(async () => root.render(React.createElement(component, props))); },
    async unmount() { await act(async () => root.unmount()); unmounted = true; },
  });
  return dom.window.document;
}

function gallery(calls) {
  return props => {
    calls.push(props);
    return React.createElement('div', { 'data-host-gallery': true },
      props.images.map(({ attachment }) => React.createElement('button', {
        key: attachment.id, type: 'button', 'aria-label': `Open ${attachment.id}`,
      }, React.createElement('img', { src: `/attachments/${attachment.id}`, alt: attachment.id }))));
  };
}

test('text and multiple images render through the host gallery in attachment order', async t => {
  const calls = [];
  const first = photo('first');
  const second = photo('second');
  const content = [text('Please compare'), first, text(' these photos'), second];
  const before = structuredClone(content);
  const doc = await mount(t, content, gallery(calls));
  assert.match(doc.querySelector('.mtx-bubble').textContent, /Please compare[\s\S]*these photos/);
  assert.deepEqual([...doc.querySelectorAll('img')].map(img => img.alt), ['first', 'second']);
  assert.equal(doc.querySelector('.mtx-img'), null);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.align, 'end');
    assert.equal(call.images.length, 2);
    assert.equal(call.images[0].attachment, first.attachment);
    assert.equal(call.images[1].attachment, second.attachment);
  }
  assert.deepEqual(content, before, 'Rendering must not rewrite message content');
});

test('reopening an original never unarchives its remembered child implicitly', async t => {
  const opened = [];
  await mount(t, [text('Original')], gallery([]), {
    activePath: { 'session-test': 'archived-child' }, open: id => opened.push(id),
    versions: [{ sessionId: 'session-test' }, { sessionId: 'archived-child', parentSessionId: 'session-test', archived: true }],
  });
  assert.deepEqual(opened, []);
});

// A family: the original (this session) and one newer version of turn 1.
const family = [
  { sessionId: 'session-test', createdAt: 1, turns: [{ turn: 1, text: 'Original', time: 1 }] },
  { sessionId: 'newer', parentSessionId: 'session-test', targetTurn: 1, operation: 'edit', createdAt: 2, turns: [{ turn: 1, text: 'Edited', time: 2 }] },
  { sessionId: 'older', parentSessionId: 'session-test', targetTurn: 1, operation: 'edit', createdAt: 3, turns: [{ turn: 1, text: 'Other', time: 3 }] },
];
const activity = { 'session-test': { updatedAt: 10 }, newer: { updatedAt: 50 }, older: { updatedAt: 20 } };

test('opening the original follows the open-a-conversation choice', async t => {
  for (const [prefs, expected] of [
    [{ openVersion: 'recent' }, ['newer']],
    [undefined, ['newer']],
    [{ rememberPath: true }, ['older']],
    [{ openVersion: 'last' }, ['older']],
    [{ rememberPath: false }, []],
    [{ openVersion: 'root' }, []],
  ]) {
    const opened = [];
    await t.test(JSON.stringify(prefs ?? 'default'), async t => {
      await mount(t, [text('Original')], gallery([]), { prefs, versions: family, rows: activity,
        activePath: { 'session-test': 'older' }, open: id => opened.push(id) });
      assert.deepEqual(opened, expected);
    });
  }
});

test('most recent decides once on arrival and never pulls a reader away later', async t => {
  const opened = [];
  const controls = {};
  const rows = { ...activity, newer: { updatedAt: 5 } };
  await mount(t, [text('Original')], gallery([]), { prefs: { openVersion: 'recent' }, versions: family, rows, controls,
    open: id => opened.push(id) });
  assert.deepEqual(opened, ['older']);
  // Back on the original after that restore, newer activity elsewhere changes nothing.
  rows.newer.updatedAt = 99;
  await controls.render({ node: { data: { content: [text('Original')], seq: 2 }, location: { turn: { turn: 1 } } } });
  assert.deepEqual(opened, ['older']);
});

test('paging back to the original with the version ring is never bounced to another version', async t => {
  for (const openVersion of ['recent', 'last']) {
    await t.test(openVersion, async t => {
      const opened = [];
      const controls = {};
      const doc = await mount(t, [text('Edited')], gallery([]), { prefs: { openVersion }, versions: family, rows: activity, controls,
        activePath: { 'session-test': 'newer' }, open: id => opened.push(id), props: { sessionId: 'newer' } });
      assert.equal(doc.querySelector('.mtx-ring span').textContent, '2/3');
      await act(async () => doc.querySelector('.mtx-ring button').click());
      assert.deepEqual(opened, ['session-test']);
      await controls.render({ sessionId: 'session-test', node: { data: { content: [text('Original')], seq: 2 }, location: { turn: { turn: 1 } } } });
      assert.deepEqual(opened, ['session-test'], 'the original the user paged to stays open');
    });
  }
});

test('native Quote and context-menu selection source is the message text, not its controls', async t => {
  const doc = await mount(t, [text('Quote this prompt')], gallery([]));
  const source = doc.querySelector('[data-text-interaction-source]');
  assert.ok(source, 'DSH 0.2.2 text gestures require an explicit source');
  assert.equal(source.textContent, 'Quote this prompt');
  assert.equal(source.contains(doc.querySelector('.mtx-actions')), false);
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  assert.equal(doc.querySelector('[data-text-interaction-source]'), null, 'Editing is not a transcript selection source');
});

test('an image-only message still displays its image', async t => {
  const doc = await mount(t, [photo('only')], gallery([]));
  assert.equal(doc.querySelector('img')?.alt, 'only');
});

test('DSH async image loader displays attachments without the retired gallery callback', async t => {
  const doc = await mount(t, [photo('async')], undefined, {
    props: { loadImage: async () => '/attachments/async.png' },
  });
  assert.equal(doc.querySelector('img')?.getAttribute('src'), '/attachments/async.png');
});

for (const callback of [undefined, null, 'unavailable']) {
  test(`missing/non-function host renderer falls back safely (${String(callback)})`, async t => {
    const doc = await mount(t, [text('Photo'), photo('one')], callback);
    assert.equal(doc.querySelector('img'), null);
    assert.equal(doc.querySelector('.mtx-img')?.textContent, '1 image(s) kept as-is');
  });
}

test('text-only messages do not invoke the gallery or display an image notice', async t => {
  const calls = [];
  const doc = await mount(t, [text('Hello')], gallery(calls));
  assert.equal(calls.length, 0);
  assert.equal(doc.querySelector('.mtx-bubble').textContent, 'Hello');
  assert.equal(doc.querySelector('.mtx-img'), null);
});

test('an image block without an attachment reports unavailable', async t => {
  const calls = [];
  const doc = await mount(t, [text('Photo'), { type: 'image' }], gallery(calls));
  assert.equal(calls.length, 0);
  assert.equal(doc.querySelector('.mtx-img')?.textContent, 'Image unavailable');
});

test('native content factory receives ordered image blocks and a working fallback without child declarations', async t => {
  const calls = [];
  const parts = [photo('red'), photo('blue')];
  const loader = async attachment => `/images/${attachment.id}.png`;
  const doc = await mount(t, parts, undefined, { props: {
    loadImage: loader,
    renderFactorySlot(name, props, options) { calls.push({ name, props }); return options.fallback; },
  } });
  assert.deepEqual([...doc.querySelectorAll('img')].map(img => img.getAttribute('src')), ['/images/red.png', '/images/blue.png']);
  assert.ok(calls.length);
  assert.equal(doc.querySelector('.mtx-native-images')?.parentElement.className, 'mtx-row');
  assert.equal(doc.querySelector('.mtx-bubble'), null, 'Image-only factory content must not acquire a second bubble');
  for (const { name, props } of calls) {
    assert.equal(name, 'conversation.chat.user.content');
    assert.equal(props.loadImage, loader);
    assert.equal(props.content.text, '');
    assert.equal(props.content.attachments[0].image.attachment, parts[0].attachment);
    assert.equal(props.content.attachments[1].image.attachment, parts[1].attachment);
  }
});

test('legacy gallery takes precedence over the factory and loader', async t => {
  const unexpected = () => assert.fail('Legacy callback should own rendering');
  const doc = await mount(t, [photo('legacy')], gallery([]), { props: { loadImage: unexpected, renderFactorySlot: unexpected } });
  assert.equal(doc.querySelector('img').alt, 'legacy');
  assert.ok(doc.querySelector('.mtx-bubble img'));
  assert.equal(doc.querySelector('.mtx-native-images'), null);
});

test('imported file cards and images reach the native factory in attachment order', async t => {
  const file = { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'unavailable.txt', mediaType: 'text/plain', bytes: 4 } };
  const image = photo('imported');
  const content = [text('Imported prompt'), file, image];
  const before = structuredClone(content);
  const calls = [];
  const doc = await mount(t, content, undefined, { props: {
    loadImage: () => '/imported.png',
    renderFactorySlot(name, props, options) { calls.push({ name, props }); return options.fallback; },
  } });
  assert.match(doc.body.textContent, /unavailable\.txt/);
  assert.equal(doc.querySelector('img')?.alt, 'imported.png');
  for (const { name, props } of calls) {
    assert.equal(name, 'conversation.chat.user.content');
    assert.equal(props.content.attachments[0].file, file.attachment);
    assert.equal(props.content.attachments[1].image.attachment, image.attachment);
  }
  assert.ok(calls.length);
  assert.deepEqual(content, before);
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === 'Cancel').click());
  assert.match(doc.body.textContent, /unavailable\.txt/);
});

test('a file-only message uses the native factory without an image loader', async t => {
  const file = { type: 'file', attachment: { name: 'metadata-only.txt' } };
  let rendered = false;
  const doc = await mount(t, [file], undefined, { props: {
    renderFactorySlot(_name, props, options) {
      rendered = true;
      assert.equal(props.content.attachments[0].file, file.attachment);
      return options.fallback;
    },
  } });
  assert.ok(rendered);
  assert.match(doc.body.textContent, /metadata-only\.txt/);
  assert.equal(doc.querySelector('.mtx-bubble'), null);
});

test('native factory content sits above the text bubble in the full message row', async t => {
  const doc = await mount(t, [text('Caption'), photo('native')], undefined, { props: {
    loadImage: async () => '/native.png',
    renderFactorySlot(_name, _props, options) { return options.fallback; },
  } });
  const row = doc.querySelector('.mtx-row');
  assert.equal(row.firstElementChild.className, 'mtx-native-images');
  assert.ok(row.firstElementChild.querySelector('img'));
  assert.equal(doc.querySelector('.mtx-bubble').textContent, 'Caption');
  assert.equal(doc.querySelector('.mtx-bubble img'), null);
});

test('cached URLs render without loading and thumbnail opens the original safely', async t => {
  const loadImage = Object.assign(() => assert.fail('Cache hit should avoid loading'), { peek: () => '/cached.png' });
  const doc = await mount(t, [photo('cached')], undefined, { props: { loadImage } });
  const opened = [];
  doc.defaultView.open = (...args) => opened.push(args);
  await act(async () => doc.querySelector('.mtx-thumb').click());
  assert.deepEqual(opened, [['/cached.png', '_blank', 'noopener,noreferrer']]);
});

test('sync loader and throwing peek are supported', async t => {
  const loadImage = Object.assign(() => '/sync.png', { peek() { throw new Error('cache miss'); } });
  const doc = await mount(t, [photo('sync')], undefined, { props: { loadImage } });
  assert.equal(doc.querySelector('img').getAttribute('src'), '/sync.png');
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('Russian fallback images show loading, open and unavailable messages through the official locale', async t => {
  const pending = deferred();
  const locale = createLocale(['ru-RU']);
  const doc = await mount(t, [photo('ru')], undefined, { locale, props: { loadImage: () => pending.promise } });
  assert.equal(doc.querySelector('[role="status"]').textContent, 'ru.png: Загрузка изображения…');
  await act(async () => pending.resolve('/ru.png'));
  assert.equal(doc.querySelector('.mtx-thumb').title, 'Открыть изображение');
  await act(async () => doc.querySelector('img').dispatchEvent(new doc.defaultView.Event('error')));
  assert.equal(doc.querySelector('[role="status"]').textContent, 'ru.png: Изображение недоступно');
});

test('Russian native-factory fallback and edit/cancel show the images being edited with translated controls', async t => {
  const locale = createLocale(['ru']);
  const doc = await mount(t, [text('Photo'), photo('one'), { type: 'image' }], undefined, { locale, props: {
    loadImage: async () => '/one.png',
    renderFactorySlot(_name, _props, options) { return options.fallback; },
  } });
  assert.ok(doc.querySelector('.mtx-native-images img'));
  assert.match(doc.body.textContent, /Изображение недоступно/);
  assert.equal(doc.querySelector('[data-act="edit"]').title, 'Редактировать сообщение');
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  // The stored image is a removable chip; the block without an attachment is not one.
  assert.deepEqual([...doc.querySelectorAll('.mtx-chip img')].map(img => img.getAttribute('src')), ['/one.png']);
  assert.equal(doc.querySelector('[data-act="remove-attachment"]').title, 'Удалить');
  assert.equal(doc.querySelector('[data-act="add-image"]').title, 'Добавить изображения');
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === 'Отмена').click());
  assert.ok(doc.querySelector('.mtx-native-images img'));
});

// The host refuses a version whose first request cannot fit the model window.
function refusingFetch(posts) {
  return async (url, init) => {
    if (init?.method !== 'POST') return { ok: true, json: async () => ({ versions: [] }) };
    posts.push(JSON.parse(init.body));
    return { ok: false, status: 409, json: async () => ({ error: '这条消息连同之前的对话约 101174 token，超过模型 80000 token 的上下文窗口',
      code: 'context-window', tokens: 101174, window: 80000 }) };
  };
}

test('a context-window refusal is explained in the editor in the user\'s language and keeps the draft', async t => {
  const posts = [];
  const doc = await mount(t, [text('Late question')], undefined, { locale: createLocale(['zh']), fetch: refusingFetch(posts) });
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  const area = doc.querySelector('textarea');
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === '发送').click());
  assert.equal(posts.length, 1);
  assert.equal(posts[0].action, 'edit');
  assert.equal(doc.querySelector('.mtx-error').textContent,
    `这条消息连同之前的对话约 ${(101174).toLocaleString()} token，超过模型 ${(80000).toLocaleString()} token 的上下文窗口，新版本将无法回复。请编辑或重试更早的消息。`);
  assert.equal(doc.querySelector('textarea'), area, 'The editor stays open with the draft');
  assert.equal(area.value, 'Late question');
});

test('a context-window refusal of a retry is explained under the message', async t => {
  const posts = [];
  const doc = await mount(t, [text('Late question')], undefined, { style: 'claude', locale: createLocale(['ru']), fetch: refusingFetch(posts) });
  await act(async () => doc.querySelector('[data-act="retry"]').click());
  assert.deepEqual(posts.map(post => post.action), ['retry']);
  assert.match(doc.querySelector('.mtx-error').textContent, /^Это сообщение вместе с предыдущим разговором занимает около .+ токенов/);
  assert.ok(doc.querySelector('.mtx-error').textContent.includes((80000).toLocaleString()));
});

// Issue #17: images can be removed and added while editing, and image-only messages edited and retried.
function acceptingFetch(posts, reply = () => ({ ok: true, status: 200, body: { sessionId: 'session-new', queuedTurns: 1 } })) {
  return async (url, init) => {
    if (init?.method !== 'POST') return { ok: true, json: async () => ({ versions: [] }) };
    posts.push(JSON.parse(init.body));
    const { ok, status, body } = reply();
    return { ok, status, json: async () => body };
  };
}
async function until(condition) {
  for (let tries = 0; tries < 100 && !condition(); tries++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
  assert.ok(condition(), 'Timed out waiting for the editor');
}
const button = (doc, label) => [...doc.querySelectorAll('button')].find(candidate => candidate.textContent === label);
const png = (doc, name) => new doc.defaultView.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });
function withPreviews(doc) {
  const urls = { made: [], revoked: [] };
  doc.defaultView.URL.createObjectURL = file => { const url = `blob:qa/${file.name}`; urls.made.push(url); return url; };
  doc.defaultView.URL.revokeObjectURL = url => urls.revoked.push(url);
  return urls;
}
async function pick(doc, files) {
  const input = doc.querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await act(async () => input.dispatchEvent(new doc.defaultView.Event('change', { bubbles: true })));
}

test('an image-only message can be edited and retried, and a caption is sent without a text block index', async t => {
  const posts = [];
  const doc = await mount(t, [photo('only')], undefined, { style: 'claude', fetch: acceptingFetch(posts),
    props: { loadImage: async () => '/only.png' } });
  assert.equal(doc.querySelector('[data-act="edit"]').disabled, false);
  assert.equal(doc.querySelector('[data-act="retry"]').disabled, false);
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  assert.equal(doc.querySelector('textarea').value, '');
  assert.equal(doc.querySelectorAll('.mtx-chip').length, 1);
  assert.equal(button(doc, 'Save').disabled, false, 'An image alone is a message');
  await act(async () => {
    const area = doc.querySelector('textarea');
    Object.getOwnPropertyDescriptor(doc.defaultView.HTMLTextAreaElement.prototype, 'value').set.call(area, 'What is this?');
    area.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  });
  await act(async () => button(doc, 'Save').click());
  await until(() => posts.length === 1);
  assert.deepEqual(posts[0], { action: 'edit', sessionId: 'session-test', eventSeq: 2, text: 'What is this?', stopPrevious: true });
  await until(() => !doc.querySelector('textarea'));
  await act(async () => doc.querySelector('[data-act="retry"]').click());
  await until(() => posts.length === 2);
  assert.deepEqual(posts[1], { action: 'retry', sessionId: 'session-test', turn: 1, stopPrevious: true });
});

test('removing a kept image and adding new ones sends the edited attachment list in order', async t => {
  const posts = [];
  const doc = await mount(t, [text('Compare'), photo('a'), photo('b')], undefined, { fetch: acceptingFetch(posts),
    props: { loadImage: async attachment => `/${attachment.id}.png` } });
  const urls = withPreviews(doc);
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  assert.deepEqual([...doc.querySelectorAll('.mtx-chip img')].map(img => img.getAttribute('src')), ['/a.png', '/b.png']);
  await act(async () => doc.querySelectorAll('[data-act="remove-attachment"]')[0].click());
  await pick(doc, [png(doc, 'new.png'), png(doc, 'other.png')]);
  assert.deepEqual([...doc.querySelectorAll('.mtx-chip img')].map(img => img.getAttribute('src')),
    ['/b.png', 'blob:qa/new.png', 'blob:qa/other.png']);
  // Remove one added image again: its preview is released.
  await act(async () => doc.querySelectorAll('[data-act="remove-attachment"]')[2].click());
  assert.deepEqual(urls.revoked, ['blob:qa/other.png']);
  await act(async () => button(doc, 'Send').click());
  await until(() => posts.length === 1);
  assert.deepEqual(posts[0], { action: 'edit', sessionId: 'session-test', eventSeq: 2, blockIndex: 0, text: 'Compare',
    attachments: [{ keep: 2 }, { type: 'image', mediaType: 'image/png', data: 'iVBORw==', name: 'new.png' }],
    stopPrevious: true });
  await until(() => !doc.querySelector('textarea'));
  assert.deepEqual(urls.revoked, ['blob:qa/other.png', 'blob:qa/new.png'], 'Previews are released when the edit is sent');
});

test('an unchanged attachment set is left out of the request, and removing everything disables sending', async t => {
  const posts = [];
  const doc = await mount(t, [text('Keep'), photo('a')], undefined, { fetch: acceptingFetch(posts) });
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  await act(async () => doc.querySelector('[data-act="remove-attachment"]').click());
  await act(async () => {
    const area = doc.querySelector('textarea');
    Object.getOwnPropertyDescriptor(doc.defaultView.HTMLTextAreaElement.prototype, 'value').set.call(area, ' ');
    area.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  });
  assert.equal(button(doc, 'Send').disabled, true, 'Nothing would be left to send');
  await act(async () => button(doc, 'Cancel').click());
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  await act(async () => button(doc, 'Send').click());
  await until(() => posts.length === 1);
  assert.equal('attachments' in posts[0], false);
});

test('pasted and dropped images join the edit; other files are refused in the user\'s language', async t => {
  const posts = [];
  const doc = await mount(t, [text('Paste here')], undefined, { locale: createLocale(['zh']), fetch: acceptingFetch(posts) });
  const urls = withPreviews(doc);
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  const paste = new doc.defaultView.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [png(doc, 'pasted.png')], getData: () => '' } });
  await act(async () => doc.querySelector('textarea').dispatchEvent(paste));
  assert.equal(paste.defaultPrevented, true);
  const drop = new doc.defaultView.Event('drop', { bubbles: true, cancelable: true });
  const pdf = new doc.defaultView.File(['%PDF'], 'notes.pdf', { type: 'application/pdf' });
  Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [png(doc, 'dropped.png'), pdf] } });
  await act(async () => doc.querySelector('.mtx-editor').dispatchEvent(drop));
  assert.equal(drop.defaultPrevented, true);
  assert.deepEqual(urls.made, ['blob:qa/pasted.png', 'blob:qa/dropped.png']);
  assert.equal(doc.querySelector('.mtx-error').textContent, '只能添加能正常打开的 PNG、JPEG、WebP 或 GIF 图片。');
  assert.equal(doc.querySelectorAll('.mtx-chip').length, 2);
  await act(async () => button(doc, '取消').click());
  assert.deepEqual(urls.revoked, urls.made, 'Cancelling releases every preview');
});

for (const [reason, limit, message] of [
  ['TOO_MANY_IMAGES', 4, '一条消息最多可带 4 张图片。'],
  ['IMAGE_TOO_LARGE', undefined, '图片太大，无法发送。请换一张更小的图片。'],
  ['MODEL_DOES_NOT_SUPPORT_IMAGES', undefined, '此对话的模型不支持图片输入。'],
  // A damaged file: DSH's own message is English only.
  ['INVALID_IMAGE', undefined, '只能添加能正常打开的 PNG、JPEG、WebP 或 GIF 图片。'],
  ['INVALID_ATTACHMENT_REF', undefined, 'Host says the image is corrupt.'],
]) {
  test(`a refused image (${reason}) is explained in the editor, which keeps the added images`, async t => {
    const posts = [];
    const doc = await mount(t, [text('Look')], undefined, { locale: createLocale(['zh']), fetch: acceptingFetch(posts, () => ({
      ok: false, status: 409, body: { error: 'Host says the image is corrupt.', code: 'attachment', reason, ...limit === undefined ? {} : { limit } },
    })) });
    withPreviews(doc);
    await act(async () => doc.querySelector('[data-act="edit"]').click());
    await pick(doc, [png(doc, 'big.png')]);
    await act(async () => button(doc, '发送').click());
    await until(() => !!doc.querySelector('.mtx-error'));
    assert.equal(doc.querySelector('.mtx-error').textContent, message);
    assert.equal(doc.querySelectorAll('.mtx-chip').length, 1);
    assert.equal(posts[0].attachments.length, 1);
  });
}

test('an added image that does not decode shows its name in the chip, not a broken image', async t => {
  const doc = await mount(t, [text('Look')], undefined, { fetch: acceptingFetch([]) });
  withPreviews(doc);
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  await pick(doc, [png(doc, 'not-really.png')]);
  assert.equal(doc.querySelector('.mtx-chip img').getAttribute('src'), 'blob:qa/not-really.png');
  await act(async () => doc.querySelector('.mtx-chip img').dispatchEvent(new doc.defaultView.Event('error')));
  assert.equal(doc.querySelector('.mtx-chip img'), null);
  assert.equal(doc.querySelector('.mtx-chip .mtx-chip-name').textContent, 'not-really.png');
});

test('Versions cards show what each version sent: an edit that left only images shows them, not the deleted text', async t => {
  const original = 'First turn with images.';
  const versions = [
    { sessionId: 'session-test', createdAt: 1, turns: [{ turn: 1, text: original, images: 2, time: 1 }] },
    { sessionId: 'cleared', parentSessionId: 'session-test', targetTurn: 1, operation: 'edit', before: original, after: '',
      createdAt: 2, turns: [{ turn: 1, text: '', images: 1, time: 2 }] },
    { sessionId: 'swapped', parentSessionId: 'session-test', targetTurn: 1, operation: 'edit', before: original, after: original,
      createdAt: 3, turns: [{ turn: 1, text: original, images: 2, time: 3 }] },
    { sessionId: 'retried', parentSessionId: 'session-test', targetTurn: 1, operation: 'retry', before: original, createdAt: 4 },
    { sessionId: 'loading', parentSessionId: 'session-test', targetTurn: 1, operation: 'edit', before: original, after: '', createdAt: 5 },
  ];
  const doc = await mount(t, [], undefined, { view: 'versions', versions, locale: createLocale(['zh']) });
  await until(() => doc.querySelectorAll('.mtx-card').length === 6);
  const sub = id => doc.querySelector(`.mtx-card[data-id="${id}#t1"] .mtx-card-sub`).textContent;
  assert.match(sub('session-test'), /^“First turn with images\.” · 2 张图片 · /);
  assert.match(sub('cleared'), /^1 张图片 · /);
  assert.doesNotMatch(sub('cleared'), /First turn/);
  assert.match(sub('swapped'), /^“First turn with images\.” · 2 张图片 · /);
  assert.match(sub('retried'), /^“First turn with images\.” · /);
  assert.doesNotMatch(sub('loading'), /First turn/);
});

test('Russian image retention fallback works when no image renderer is supplied', async t => {
  const doc = await mount(t, [photo('one')], undefined, { locale: createLocale(['ru']) });
  assert.equal(doc.querySelector('.mtx-img').textContent, 'Изображений сохранено как есть: 1');
});

test('pending loads never become src values; rebind ignores stale resolutions and clears a previous URL', async t => {
  const controls = {};
  const old = deferred();
  const next = deferred();
  const part = photo('same');
  const doc = await mount(t, [part], undefined, { controls, props: { loadImage: () => old.promise } });
  assert.equal(doc.querySelector('img'), null);
  assert.match(doc.body.textContent, /Loading image/);
  await controls.render({ loadImage: () => next.promise });
  await act(async () => old.resolve('/stale.png'));
  assert.equal(doc.querySelector('img'), null);
  await act(async () => next.resolve('/next.png'));
  assert.equal(doc.querySelector('img').getAttribute('src'), '/next.png');
  const last = deferred();
  await controls.render({ node: { data: { content: [photo('other')], seq: 3 } }, loadImage: () => last.promise });
  assert.equal(doc.querySelector('img'), null, 'A different attachment cannot show the previous URL');
  await act(async () => last.resolve('/last.png'));
  assert.equal(doc.querySelector('img').getAttribute('src'), '/last.png');
});

test('session rebind remounts even with the same attachment and loader', async t => {
  const controls = {};
  const pending = [deferred(), deferred()];
  let calls = 0;
  const doc = await mount(t, [photo('shared')], undefined, { controls, props: { loadImage: () => pending[calls++].promise } });
  await controls.render({ sessionId: 'another-session' });
  await act(async () => pending[0].resolve('/old-session.png'));
  assert.equal(doc.querySelector('img'), null);
  await act(async () => pending[1].resolve('/new-session.png'));
  assert.equal(doc.querySelector('img').getAttribute('src'), '/new-session.png');
});

for (const outcome of ['reject', 'throw', 'empty', 'object']) {
  test(`loader ${outcome} leaves a readable unavailable notice`, async t => {
    const loadImage = () => {
      if (outcome === 'throw') throw new Error('missing');
      if (outcome === 'reject') return Promise.reject(new Error('missing'));
      return outcome === 'empty' ? '' : {};
    };
    const doc = await mount(t, [photo('missing')], undefined, { props: { loadImage } });
    assert.equal(doc.querySelector('img'), null);
    assert.match(doc.body.textContent, /missing.png: Image unavailable/);
  });
}

test('image decode failure removes the broken thumbnail', async t => {
  const doc = await mount(t, [photo('broken')], undefined, { props: { loadImage: async () => '/broken.png' } });
  await act(async () => doc.querySelector('img').dispatchEvent(new doc.defaultView.Event('error')));
  assert.equal(doc.querySelector('img'), null);
  assert.match(doc.body.textContent, /Image unavailable/);
});

test('missing attachments do not hide good images in the same message', async t => {
  const doc = await mount(t, [photo('good'), { type: 'image' }], undefined, { props: { loadImage: async () => '/good.png' } });
  assert.equal(doc.querySelector('img').getAttribute('src'), '/good.png');
  assert.match(doc.body.textContent, /Image unavailable/);
});

test('settling a load after unmount is harmless', async t => {
  const controls = {};
  const pending = deferred();
  const doc = await mount(t, [photo('late')], undefined, { controls, props: { loadImage: () => pending.promise } });
  await controls.unmount();
  await act(async () => pending.resolve('/late.png'));
  assert.equal(doc.querySelector('img'), null);
});

test('editing ignores the bubble\'s outstanding load, shows the image in the editor, and cancelling reloads it', async t => {
  const pending = [deferred(), deferred(), deferred()];
  let calls = 0;
  const doc = await mount(t, [text('Edit'), photo('edit')], undefined, { props: { loadImage: () => pending[calls++].promise } });
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  await act(async () => pending[0].resolve('/obsolete.png'));
  assert.equal(doc.querySelector('img'), null);
  assert.equal(doc.querySelectorAll('.mtx-chip').length, 1);
  await act(async () => pending[1].resolve('/chip.png'));
  assert.equal(doc.querySelector('.mtx-chip img').getAttribute('src'), '/chip.png');
  await act(async () => [...doc.querySelectorAll('button')].find(button => button.textContent === 'Cancel').click());
  await act(async () => pending[2].resolve('/restored.png'));
  assert.equal(doc.querySelector('img').getAttribute('src'), '/restored.png');
});

test('editing lists the images by name where the host offers no loader, and cancelling restores the host gallery', async t => {
  const calls = [];
  const doc = await mount(t, [text('Describe this'), photo('one')], gallery(calls));
  assert.ok(doc.querySelector('img'));
  await act(async () => doc.querySelector('[data-act="edit"]').click());
  assert.equal(doc.querySelector('textarea')?.value, 'Describe this');
  assert.equal(doc.querySelector('img'), null);
  assert.equal(doc.querySelector('.mtx-chip .mtx-chip-name')?.textContent, 'one.png');
  const cancel = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Cancel');
  assert.ok(cancel);
  await act(async () => cancel.click());
  assert.equal(doc.querySelector('textarea'), null);
  assert.equal(doc.querySelector('img')?.alt, 'one');
});

  test('version navigation opens the selected sibling', async t => {
    const opened = [];
    const doc = await mount(t, [text('Hello')], gallery([]), { open: id => opened.push(id), versions: [
      { sessionId: 'session-test', createdAt: 1 },
      { sessionId: 'sibling', parentSessionId: 'session-test', targetTurn: 1, createdAt: 2 },
    ] });
    const ring = doc.querySelector('.mtx-ring');
    assert.ok(ring, 'Version navigation must render');
    assert.match(ring.textContent, /1\/2/);
    await act(async () => ring.querySelectorAll('button')[1].click());
    assert.deepEqual(opened, ['sibling']);
  });
