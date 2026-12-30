// Run against test/fixtures/dsh-acceptance.mjs in a disposable local DSH home.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { deepseekExportEntries } from '../test/fixtures/deepseek-export.mjs';
const base = process.argv[2] ?? 'http://127.0.0.1:61587';
const phase = process.argv[3];
assert.ok(phase === undefined || phase === 'fresh' || phase === 'restart', 'Phase must be fresh or restart');
const url = new URL(base);
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Use a local acceptance server');
const launch = new URL(process.argv[4] ?? base);
assert.equal(launch.origin, url.origin, 'The launch URL must belong to the local acceptance server');
const auth = await fetch(launch, { redirect: 'manual' });
const cookie = auth.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
function request(path, options = {}) {
  return fetch(`${url.origin}${path}`, { ...options, headers: { ...options.headers, cookie }, redirect: 'error' });
}
async function state() {
  const response = await request('/qa/state');
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result;
}
async function post(body) {
  const response = await request('/message-tree', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result;
}
const team = await request('/qa/team', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: 'session-qa-live' }) });
assert.ok([200, 404].includes(team.status), `Team fixture returned HTTP ${team.status}`);
const teamHost = team.status === 200;
const teamMode = session => session.events.findLast(event => event.type === 'team/mode'
  && event.seq >= session.inheritedEventCount)?.data.enabled === true;
async function assertTeamModeCarried(sourceId, childId) {
  if (!teamHost) return;
  const { sessions } = await state();
  const [source, child] = [sourceId, childId].map(id => sessions.find(session => session.header.id === id));
  assert.equal(teamMode(child), teamMode(source), `Branch ${childId} must keep the Team mode of ${sourceId}`);
}
// A version's own marker follows the end-seed event at its inherited cut.
function ownMarker(session) {
  const [cut, marker] = session.events.slice(session.inheritedEventCount);
  assert.deepEqual([cut.type, cut.data.inherited], ['session/end-seed', true]);
  assert.equal(marker.type, 'message-tree/version');
  assert.equal(marker.data.sessionId, session.header.id);
  return marker;
}
const before = await state();
const isUser = event => event.type === 'user/message' && event.data.source.kind === 'user';
// On the second invocation this must resume an already persisted seeded child,
// not only read its log while creating another child from an unseeded root.
const persistedBranches = before.sessions.filter(session => session.header.isSeeded && !session.live
  && session.events.some(event => event.type === 'message-tree/version' && event.data.sessionId === session.header.id));
const persistedBranch = persistedBranches.find(teamMode) ?? persistedBranches[0];
if (phase === 'restart') assert.ok(persistedBranch, 'Restart must restore a previously persisted seeded branch');
if (phase === 'restart' && teamHost) assert.ok(teamMode(persistedBranch), 'A branch keeps its Team mode across restart');
if (phase === 'restart') {
  for (const id of ['session-qa-live', 'session-qa-cold']) {
    const root = before.sessions.find(session => session.header.id === id);
    const edited = persistedBranches.find(session => session.header.parentSession === id &&
      session.events.some(event => isUser(event) && event.data.content[0]?.text === 'Parent-only turn after the nested edit.'));
    assert.ok(edited, `The edited parent of ${id} must restore its subsequent turn`);
    const nested = persistedBranches.find(session => session.header.parentSession === edited.header.id);
    assert.ok(nested, 'Restore the nested edit under its selected parent');
    const users = nested.events.filter(isUser);
    assert.deepEqual(users.map(event => event.data.content[0].text), ['Edited in real DSH; retain both images.', 'Nested turn-two edit.']);
    assert.deepEqual(users[0].data.content.slice(1), root.events.find(isUser).data.content.slice(1));
    assert.equal(ownMarker(nested).data.effect.targetTurn, 2);
    assert.equal(teamMode(nested), teamMode(edited));
  }
}
if (phase === 'fresh') assert.equal(persistedBranch, undefined, 'Fresh acceptance must start without old branches');
if (persistedBranch) {
  const marker = persistedBranch.events.find(event => event.type === 'message-tree/version' && event.data.sessionId === persistedBranch.header.id);
  const retried = await post({ action: 'retry', sessionId: persistedBranch.header.id, turn: marker.data.effect.targetTurn });
  await assertTeamModeCarried(persistedBranch.header.id, retried.sessionId);
  console.log('Persisted seeded branch resumed and retried successfully.');
}
for (const id of ['session-qa-live', 'session-qa-cold']) {
  const source = before.sessions.find(session => session.header.id === id);
  assert.ok(source, 'The acceptance fixture must be mounted');
  const original = source.events.find(isUser);
  const result = await post({
    action: 'edit', sessionId: id, eventSeq: original.seq, blockIndex: 0,
    text: 'Edited in real DSH; retain both images.', stopPrevious: true,
  });
  const after = await state();
  const child = after.sessions.find(session => session.header.id === result.sessionId);
  assert.equal(child.header.isSeeded, true);
  assert.ok(Number.isSafeInteger(child.inheritedEventCount));
  const edited = child.events.findLast(isUser);
  assert.equal(edited.data.content[0].text, 'Edited in real DSH; retain both images.');
  assert.deepEqual(edited.data.content.filter(block => block.type === 'image'), original.data.content.filter(block => block.type === 'image'));
  assert.equal(child.events.filter(isUser).length, 1);
  assert.equal(child.events.filter(event => event.type === 'turn/start').length, 1, 'The inherited inbox must not replay extra turns');
  ownMarker(child);
  assert.ok(child.events.findLast(event => event.type === 'assistant/message')?.data.message.content
    .some(block => block.text?.includes('Received 2 images')));
  const preserved = after.sessions.find(session => session.header.id === id).events;
  assert.deepEqual(preserved.slice(0, source.events.length), source.events);
  assert.equal(preserved.filter(isUser).length, 2);
  await assertTeamModeCarried(id, result.sessionId);
  const treeResponse = await request(`/message-tree?sessionId=${result.sessionId}`);
  assert.equal(treeResponse.status, 200);
  const tree = await treeResponse.json();
  assert.equal(tree.versions.find(version => version.sessionId === result.sessionId).targetTurn, 1);
  const retried = await post({ action: 'retry', sessionId: result.sessionId, turn: 1, stopPrevious: true });
  const retriedState = await state();
  assert.equal(retriedState.sessions.find(session => session.header.id === retried.sessionId).header.parentSession, id);
  const continuation = await request('/qa/followup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: result.sessionId, text: 'A later turn after the first branch.' }),
  });
  assert.equal(continuation.status, 200);
  const continued = (await state()).sessions.find(session => session.header.id === result.sessionId);
  const laterUser = continued.events.findLast(isUser);
  const nested = await post({ action: 'edit', sessionId: result.sessionId, eventSeq: laterUser.seq,
    blockIndex: 0, text: 'Nested turn-two edit.', stopPrevious: true });
  await state();
  const nestedTree = await (await request(`/message-tree?sessionId=${nested.sessionId}`)).json();
  const nestedVersion = nestedTree.versions.find(version => version.sessionId === nested.sessionId);
  assert.equal(nestedVersion.targetTurn, 2, 'The inherited turn-1 marker must not hide the new turn-2 marker');
  assert.equal(nestedVersion.parentSessionId, result.sessionId);
  await assertTeamModeCarried(result.sessionId, nested.sessionId);
  const growth = await request('/qa/followup', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: result.sessionId, text: 'Parent-only turn after the nested edit.' }) });
  assert.equal(growth.status, 200);
  console.log(JSON.stringify({ source: id, sourceWasLive: source.live, child: result.sessionId, teamMode: teamHost && teamMode(source),
    result: 'edit, images, local model reply, source preservation, tree, sibling retry, nested branch passed' }));
}

// Issue #17: an edit removes, keeps and adds images, and a message of images
// alone is edited and retried. Only new versions are created, so the sources
// the restart phase checks keep their own turns.
const sharp = createRequire(join(process.env.DSH_QA_MODULES, 'package.json'))('sharp');
const addedImage = { type: 'image', mediaType: 'image/png', name: 'added.png',
  data: (await sharp({ create: { width: 48, height: 24, channels: 3, background: '#16a34a' } }).png().toBuffer()).toString('base64') };
const lastUser = async sessionId => {
  const session = (await state()).sessions.find(candidate => candidate.header.id === sessionId);
  const reply = session.events.findLast(event => event.type === 'assistant/message')?.data.message.content
    .map(block => block.text ?? '').join('');
  return { session, user: session.events.findLast(isUser), reply };
};
for (const id of ['session-qa-live', 'session-qa-cold']) {
  const original = (await state()).sessions.find(session => session.header.id === id).events.find(isUser);
  const images = original.data.content.flatMap((block, index) => block.type === 'image' ? [index] : []);
  assert.equal(images.length, 2);
  const swapped = await post({ action: 'edit', sessionId: id, eventSeq: original.seq, blockIndex: 0,
    text: 'Keep the second image and add a new one.', stopPrevious: true,
    attachments: [{ keep: images[1] }, addedImage] });
  let { session, user, reply } = await lastUser(swapped.sessionId);
  assert.deepEqual(user.data.content.map(block => block.type), ['text', 'image', 'image']);
  assert.deepEqual(user.data.content[1], original.data.content[images[1]]);
  assert.match(user.data.content[2].attachment.attachmentId, /^sha256:/);
  assert.notEqual(user.data.content[2].attachment.attachmentId, original.data.content[images[0]].attachment.attachmentId);
  assert.match(reply, /Received 2 images/);
  const imageOnly = await post({ action: 'edit', sessionId: id, eventSeq: original.seq, blockIndex: 0,
    text: '', stopPrevious: true, attachments: [{ keep: images[0] }] });
  ({ user, reply } = await lastUser(imageOnly.sessionId));
  assert.deepEqual(user.data.content, [original.data.content[images[0]]]);
  assert.match(reply, /Received 1 images/);
  const captioned = await post({ action: 'edit', sessionId: imageOnly.sessionId, eventSeq: user.seq,
    text: 'A caption for a new image.', stopPrevious: true, attachments: [addedImage] });
  ({ session, user, reply } = await lastUser(captioned.sessionId));
  assert.deepEqual(user.data.content.map(block => block.type), ['image', 'text']);
  assert.equal(user.data.content[0].attachment.attachmentId, (await lastUser(swapped.sessionId)).user.data.content[2].attachment.attachmentId,
    'The same bytes are stored once');
  assert.equal(user.data.content[1].text, 'A caption for a new image.');
  assert.equal(session.header.parentSession, id, 'Edits of one message hang off its original');
  assert.match(reply, /Received 1 images/);
  const retried = await post({ action: 'retry', sessionId: imageOnly.sessionId, turn: 1, stopPrevious: true });
  ({ user, reply } = await lastUser(retried.sessionId));
  assert.deepEqual(user.data.content, [original.data.content[images[0]]]);
  assert.match(reply, /Received 1 images/);
  console.log(JSON.stringify({ source: id, result: 'image swap, image-only edit, caption with new image and image-only retry passed' }));
}

if (process.env.DSH_QA_IMPORT === '1') {
  const require = createRequire(join(process.env.DSH_QA_MODULES, '@deepseek-ai/dsh-deepseek-chat-import/package.json'));
  const { zipSync } = require('fflate');
  const sharp = require('sharp');
  const imported = session => session.header.parentSession === undefined
    && session.events.some(event => event.type === 'session/title' && event.data.title.startsWith('Imported QA:'));
  let source = before.sessions.find(imported);
  if (phase === 'restart') assert.ok(source, 'Restart must reuse the persisted imported history');
  if (!source) {
    const image = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#2563eb' } }).png().toBuffer();
    const workspace = before.workspaces.find(workspace => workspace.sessionIds.includes('session-qa-live'));
    assert.ok(workspace);
    const upload = await request(`/api/deepseek-chat-import/archive?workspaceId=${encodeURIComponent(workspace.id)}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' },
      body: zipSync(deepseekExportEntries(image)),
    });
    assert.equal(upload.status, 200);
    const lines = (await upload.text()).trim().split('\n').map(line => JSON.parse(line));
    const outcome = lines.find(line => line.type === 'outcome')?.outcome;
    assert.equal(outcome?.ok, true, JSON.stringify(lines));
    assert.equal(outcome.value.sessionIds.length, 1, JSON.stringify(outcome));
    source = (await state()).sessions.find(imported);
  }
  assert.ok(source);
  assert.equal(source.live, false, 'Import and observation must not create a live agent');
  assert.equal(source.events.some(event => event.type === 'request/header'), false);
  assert.ok(source.events.some(event => event.type === 'tool/result'));
  assert.ok(source.events.some(event => event.type === 'turn/end' && event.data.reason.kind === 'error'));
  assert.ok(!JSON.stringify(source.events).includes('Unselected original DeepSeek branch'));
  const id = source.header.id;
  for (const turn of [1, 2]) for (const action of ['edit', 'retry']) {
    const start = source.events.find(event => event.type === 'turn/start' && event.data.turn === turn);
    const original = source.events.find(event => isUser(event) && event.seq > start.seq);
    const blockIndex = original.data.content.findIndex(block => block.type === 'text');
    const result = await post({ action, sessionId: id, eventSeq: original.seq, blockIndex,
      text: `Edited imported turn ${turn}`, turn });
    const after = await state();
    const child = after.sessions.find(session => session.header.id === result.sessionId);
    const user = child.events.findLast(isUser);
    assert.equal(user.data.content[blockIndex].text, action === 'edit' ? `Edited imported turn ${turn}` : original.data.content[blockIndex].text);
    assert.deepEqual(user.data.content.filter(block => block.type !== 'text'), original.data.content.filter(block => block.type !== 'text'));
    assert.deepEqual(child.events.slice(0, start.seq), source.events.slice(0, start.seq), 'Preserve the imported tool/image prefix exactly');
    ownMarker(child);
    assert.equal(child.events.filter(event => event.type === 'session/end-seed').length, 1);
    assert.equal(child.header.parentSession, id);
    const defaultPreset = before.defaultPreset ?? 'standard';
    assert.equal(child.header.agentPreset, defaultPreset, 'Imported branches must record the configured default preset');
    assert.equal(child.header.cwd, source.header.cwd);
    assert.ok(after.workspaces.some(workspace => workspace.sessionIds.includes(id) && workspace.sessionIds.includes(child.header.id)));
    const header = child.events.findLast(event => event.type === 'request/header').data.header;
    const tools = header.tools.map(tool => tool.name);
    const expectedTools = defaultPreset === 'ptc' ? ['run_code']
      : ['read', 'write', 'edit', 'grep', 'glob', 'web_fetch', 'todo_write', 'subagent'];
    for (const name of expectedTools) {
      assert.ok(tools.includes(name), `Default preset tool ${name} must be available to imported ${action} turn ${turn}`);
    }
    const route = header.config;
    assert.equal(route.provider, 'qa-local');
    assert.equal(route.model, 'qa-model');
    assert.equal(route.reasoningEffort, 'high');
    assert.ok(child.events.findLast(event => event.type === 'assistant/message').data.message.content
      .some(block => block.text?.includes('Received 1 images')));
    const preserved = after.sessions.find(session => session.header.id === id);
    assert.equal(preserved.live, false, 'Release the temporary resumed source agent');
    assert.deepEqual(preserved.events.slice(0, source.events.length), source.events);
    // Observation/resume may append the host's seed boundary and permission
    // defaults. It must never append a model turn or change imported messages.
    assert.ok(preserved.events.slice(source.events.length).every(event =>
      ['session/end-seed', 'permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)));
    assert.equal(preserved.events.some(event => event.type === 'request/header'), false);
    const tree = await (await request(`/message-tree?sessionId=${result.sessionId}`)).json();
    assert.equal(tree.versions.find(version => version.sessionId === child.header.id).targetTurn, turn);
    assert.equal(tree.versions.find(version => version.sessionId === id).targetTurn, undefined);
  }
  console.log(`Imported history (${phase}): real ZIP upload, headerless edit/retry, tool prefix, image/file retention, error turn, workspace, default preset tools, model reply and version tree passed.`);

  // Agent Mode is the profile default from DSH 0.4.1-alpha.1.
  if (before.defaultPreset === 'ptc' && phase !== undefined) {
    const firstText = 'First edit with Chat as the new-task default.';
    const repeatedText = 'Repeated edit after changing the new-task default to Agent Mode.';
    const assertChatBranch = session => {
      assert.ok(session);
      assert.equal(session.header.parentSession, id, 'Share the imported original’s history');
      assert.equal(session.header.agentPreset, 'chat', 'Keep the edited version’s recorded mode');
      const tools = session.events.find(event => event.type === 'request/header').data.header.tools.map(tool => tool.name);
      assert.ok(tools.includes('web_fetch'), 'The first model request uses Chat tools');
      assert.ok(!tools.includes('run_code'), 'The first model request must not expose Agent Mode execution');
      assert.equal(session.events.filter(event => event.type === 'turn/start').length, 1);
    };
    if (phase === 'fresh') {
      async function setDefaultPreset(preset) {
        const response = await request('/qa/default-preset', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ preset }) });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.equal(result.preset, preset);
      }
      async function editFirstTurn(session, text) {
        const original = session.events.find(isUser);
        const blockIndex = original.data.content.findIndex(block => block.type === 'text');
        const result = await post({ action: 'edit', sessionId: session.header.id, eventSeq: original.seq, blockIndex, text });
        return (await state()).sessions.find(session => session.header.id === result.sessionId);
      }
      assert.equal(source.header.agentPreset, undefined);
      assert.ok(!source.events.some(event => event.type === 'agent-preset/selected'));
      await setDefaultPreset('chat');
      const first = await editFirstTurn(source, firstText);
      assertChatBranch(first);
      await setDefaultPreset('ptc');
      const repeated = await editFirstTurn(first, repeatedText);
      assertChatBranch(repeated);
      assert.equal(repeated.inheritedEventCount, first.inheritedEventCount);
      assert.deepEqual(repeated.events.slice(0, repeated.inheritedEventCount), first.events.slice(0, first.inheritedEventCount));
    } else {
      for (const text of [firstText, repeatedText]) {
        assertChatBranch(before.sessions.find(session => session.header.parentSession === id
          && ownMarker(session).data.effect.after === text));
      }
    }
    console.log(`Imported repeated edit (${phase}): both branches kept Chat mode and its first-request tools with Agent Mode as the new-task default.`);
  }
}

const permissionSource = 'session-qa-permissions';
const permissionEdit = 'First turn edited after switching to Read Only.';
const customEdit = 'First turn edited again after a separate approval change.';
async function permission(action, sessionId) {
  const response = await request('/qa/permissions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, sessionId }) });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return result.preset;
}
function assertBranchPermissions(session, approval) {
  const firstTurn = session.events.find(event => event.type === 'turn/start');
  assert.ok(firstTurn);
  const beforePrompt = session.events.slice(0, firstTurn.seq);
  assert.equal(beforePrompt.findLast(event => event.type === 'permission/preset')?.data.preset, 'read-only');
  assert.equal(beforePrompt.findLast(event => event.type === 'sandbox/mode')?.data.mode, 'read-only');
  assert.equal(beforePrompt.findLast(event => event.type === 'approval/policy')?.data.policy, approval);
}
if (phase === 'fresh') {
  assert.equal(await permission('create', permissionSource), 'read-only');
  const source = (await state()).sessions.find(session => session.header.id === permissionSource);
  const original = source.events.find(isUser);
  assert.ok(source.events.findLast(event => event.type === 'sandbox/mode' && event.data.mode === 'read-only').seq
    > source.events.findLast(event => event.type === 'turn/end').seq, 'The restriction must be set after both completed turns');
  const edit = (sessionId, eventSeq, text) => post({ action: 'edit', sessionId, eventSeq, blockIndex: 0, text, stopPrevious: true });
  const edited = await edit(permissionSource, original.seq, permissionEdit);
  const retried = await post({ action: 'retry', sessionId: permissionSource, turn: 1, stopPrevious: true });
  const branches = (await state()).sessions;
  const firstEdit = branches.find(session => session.header.id === edited.sessionId);
  assertBranchPermissions(firstEdit, 'ask');
  assertBranchPermissions(branches.find(session => session.header.id === retried.sessionId), 'ask');
  assert.equal(await permission('inspect', edited.sessionId), 'read-only');
  assert.equal(await permission('inspect', retried.sessionId), 'read-only');
  const customSource = await edit(permissionSource, original.seq, 'First turn as a source for an approval override.');
  assert.equal(await permission('custom', customSource.sessionId), 'custom');
  const overridden = (await state()).sessions.find(session => session.header.id === customSource.sessionId);
  const repeated = await edit(customSource.sessionId, overridden.events.find(isUser).seq, customEdit);
  const custom = (await state()).sessions.find(session => session.header.id === repeated.sessionId);
  assert.equal(custom.header.parentSession, permissionSource, 'A repeated edit still shares the original prefix');
  assertBranchPermissions(custom, 'never');
  assert.equal(await permission('inspect', repeated.sessionId), 'custom');
  assert.equal(await permission('inspect', permissionSource), 'read-only');
  console.log('Edit, Retry, and a repeated edit preserved source permissions before the first branch prompt.');
} else if (phase === 'restart') {
  const branches = before.sessions.filter(session => session.header.parentSession === permissionSource);
  const edited = branches.find(session => ownMarker(session).data.effect.after === permissionEdit);
  const retried = branches.find(session => ownMarker(session).data.effect.operation === 'retry');
  const custom = branches.find(session => ownMarker(session).data.effect.after === customEdit);
  for (const [branch, approval, preset] of [[edited, 'ask', 'read-only'], [retried, 'ask', 'read-only'], [custom, 'never', 'custom']]) {
    assert.ok(branch && !branch.live, 'Restore each permission fixture branch from disk');
    assertBranchPermissions(branch, approval);
    assert.equal(branch.events.findLast(event => event.type === 'approval/policy')?.data.policy, approval);
    assert.equal(await permission('inspect', branch.header.id), preset);
  }
  console.log('Both permissions-preserving branches and the custom approval change survived restart.');
}
