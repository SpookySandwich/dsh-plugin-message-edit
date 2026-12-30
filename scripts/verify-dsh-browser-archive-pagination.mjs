// Exercise the real DSH 0.4 sidebar and full-text index in a disposable QA home.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { closeSettings, launchQA, searchBox } from './browser-qa-utils.mjs';

const qa = await launchQA('archive-pagination');
const { page, origin, out } = qa;
const archivedRoot = 'session-qa-live';
const visibleRoot = 'session-qa-cold';
const query = 'CamelliaJuniper618';

async function state() {
  const response = await page.request.get(`${origin}/qa/state`);
  assert.equal(response.status(), 200, await response.text());
  return (await response.json()).sessions;
}

try {
  const roots = await state();
  async function branch(sessionId, text) {
    const source = roots.find(session => session.header.id === sessionId);
    const event = source.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user');
    const response = await page.request.post(`${origin}/message-tree`, {
      data: { action: 'edit', sessionId, eventSeq: event.seq, blockIndex: 0, text },
    });
    assert.equal(response.status(), 200, await response.text());
    const result = await response.json();
    assert.ok(result.sessionId);
    return result.sessionId;
  }

  // The live family's branches rank ahead of the visible match by term frequency.
  const activeText = `Active excerpt ${query}`;
  const visibleVersion = await branch(visibleRoot, activeText);
  const hiddenVersions = new Set();
  for (let i = 0; i < 22; i++) {
    hiddenVersions.add(await branch(archivedRoot, `${`${query} `.repeat(12)}branch ${i}`));
  }
  await state();
  await page.evaluate(id => window.__qa.ctx.get('uiWorkspace').archiveSession(id), archivedRoot);
  await page.waitForFunction(id => !document.querySelector(`[data-row-key="session:${id}"]`), archivedRoot);

  // Confirm the fixture actually places the visible hit past the initial host page.
  const hostPages = archived => page.evaluate(async ({ query, archived }) => {
    const sessions = window.__qa.ctx.get('sessions');
    const read = async options => {
      const controller = new AbortController();
      const hits = [];
      let end;
      for await (const frame of sessions.searchStream({ query, archived, ...options }, controller.signal)) {
        if (frame.type === 'matches') hits.push(...frame.items.map(item => item.sessionId));
        else end = frame;
      }
      return { hits, end };
    };
    for (const deadline = Date.now() + 30000; ;) {
      const first = await read({});
      const next = await read({ expanded: true, continuation: true, seen: first.hits });
      if ((first.end?.complete && next.end?.complete && first.end.hasMore && next.hits.length > 0) || Date.now() > deadline) {
        return { first, next };
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }, { query, archived });
  const raw = await hostPages('exclude');
  assert.ok(raw.first.end.complete && raw.first.end.hasMore, JSON.stringify(raw));
  assert.equal(raw.first.hits.length, 20, JSON.stringify(raw));
  assert.ok(raw.first.hits.every(id => hiddenVersions.has(id)), JSON.stringify(raw));
  assert.ok(raw.next.hits.includes(visibleVersion), JSON.stringify(raw));

  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: /Settings/ }).click();
  await page.getByRole('button', { name: 'Message Edit', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Group versions into one sidebar entry' }).setChecked(true);
  await page.getByRole('combobox', { name: 'Open a conversation at', exact: true }).selectOption('root');
  await closeSettings(page);

  await page.getByRole('button', { name: 'Search sessions', exact: true }).click();
  await searchBox(page).fill(query);
  const rows = page.locator('[class*="_searchResultRow"]');
  const match = rows.filter({ hasText: 'Cold: two images' });
  await match.waitFor({ timeout: 12000 });
  assert.equal(await rows.count(), 1, 'The archived family must stay hidden');
  assert.match(await match.innerText(), new RegExp(query));
  await page.screenshot({ path: join(out, 'grouped-archive-later-match.png') });
  await match.click();
  await page.waitForFunction(id => window.__qa.ctx.get('sessions').list.getSnapshot().byId[id]?.retainedBy?.mainView > 0, visibleVersion);
  await page.locator('.mtx-bubble').filter({ hasText: query }).waitFor();
  await page.screenshot({ path: join(out, 'grouped-archive-opened-version.png') });
  console.log('Passed: grouped search skips a host page of hidden families and opens the later matching version.');

  const archivedOnly = 'OnlyArchivedRedwood829';
  const archivedVersion = await branch(visibleRoot, `Archived excerpt ${archivedOnly} ${`${query} `.repeat(25)}`);
  await state();
  await page.evaluate(id => window.__qa.ctx.get('uiWorkspace').archiveSession(id), archivedVersion);
  await page.waitForFunction(id => window.__qa.ctx.get('workspaces').list.getSnapshot().archivedSessionIds.includes(id), archivedVersion);
  // Read a fresh client catalog after bulk fixture creation before testing navigation.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(({ root, versions }) => {
    const { byId } = window.__qa?.ctx?.get('sessions')?.list?.getSnapshot() ?? { byId: {} };
    return byId[root] && versions.every(id => byId[id]?.parentId === root);
  }, { root: visibleRoot, versions: [visibleVersion, archivedVersion] });
  const mixed = await hostPages('include');
  assert.ok(mixed.first.hits.includes(archivedVersion), JSON.stringify(mixed));
  assert.ok(!mixed.first.hits.includes(visibleVersion) && mixed.next.hits.includes(visibleVersion), JSON.stringify(mixed));

  const active = () => page.evaluate(() => {
    const list = window.__qa.ctx.get('sessions').list.getSnapshot();
    return list.ids.find(id => list.byId[id]?.retainedBy?.mainView > 0);
  });
  if (await active() === visibleVersion) {
    await page.evaluate(() => window.__qa.ctx.get('uiWorkspace').startSession());
    await page.waitForFunction(id => !window.__qa.ctx.get('sessions').list.getSnapshot().byId[id]?.retainedBy?.mainView, visibleVersion);
  }
  await page.getByRole('button', { name: 'View options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'All conversations (show archived)', exact: true }).click();
  await page.getByRole('button', { name: 'Search sessions', exact: true }).click();
  await searchBox(page).fill(query);
  const more = page.getByRole('button', { name: /more/i }).filter({ has: page.locator('[class*="_skeleton"]') });
  await more.waitFor();
  assert.doesNotMatch(await match.innerText(), /Active excerpt/);
  await page.screenshot({ path: join(out, 'show-archived-before-more.png') });
  await more.click();
  await page.waitForFunction(text => [...document.querySelectorAll('[class*="_searchResultRow"]')]
    .some(row => row.textContent.includes(text)), activeText, { timeout: 12000 });
  assert.equal(await match.count(), 1, 'The active excerpt replaces the earlier row');
  await page.screenshot({ path: join(out, 'show-archived-active-result.png') });
  await match.click();
  await page.waitForFunction(id => window.__qa.ctx.get('sessions').list.getSnapshot().byId[id]?.retainedBy?.mainView > 0, visibleVersion);
  await page.locator('.mtx-bubble').filter({ hasText: activeText }).waitFor();
  assert.equal(await active(), visibleVersion);
  await page.screenshot({ path: join(out, 'show-archived-opened-active.png') });

  await page.getByRole('button', { name: 'Search sessions', exact: true }).click();
  await searchBox(page).fill(archivedOnly);
  await match.getByText(new RegExp(archivedOnly)).waitFor();
  await match.click();
  await page.getByText(/Archived sessions cannot be opened/).waitFor();
  assert.equal(await active(), visibleVersion);
  await page.screenshot({ path: join(out, 'show-archived-only-notification.png') });

  assert.deepEqual(qa.errors, []);
  assert.deepEqual(qa.httpErrors, []);
  console.log('Passed: More replaces an archived excerpt with an active sibling and preserves the archived-only notification.');
} catch (error) {
  await page.screenshot({ path: join(out, 'grouped-archive-failure.png') });
  throw error;
} finally {
  await qa.close();
}
