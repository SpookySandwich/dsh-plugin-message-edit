import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'plugin.client.js'), 'utf8');
const rule = selector => source.match(new RegExp('\\' + selector + '\\{[^}]*\\}'))?.[0] ?? '';

test('finalized user bubbles follow the DSH content font size', () => {
  const bubble = rule('.mtx-bubble');
  const editor = rule('.mtx-textarea');
  assert.match(bubble, /font-size:var\(--dsh-content-font-size,18px\)/);
  assert.match(bubble, /line-height:1\.7/);
  assert.match(editor, /font-size:var\(--dsh-content-font-size,18px\)/);
  assert.doesNotMatch(bubble, /font-size:15px/);
  assert.doesNotMatch(editor, /font-size:15px/);
});

test('finalized user bubbles use a pale tint of the DSH blue accent', () => {
  const bubble = rule('.mtx-bubble');
  const editor = rule('.mtx-editor');
  const tint = 'background:color-mix(in srgb,var(--dsw-alias-accent-primary,#4b8dff) 12%,transparent)';
  assert.ok(bubble.includes(tint));
  assert.ok(editor.includes(tint));
  assert.ok(!bubble.includes('--dsw-alias-interactive-bg-hover'));
});
