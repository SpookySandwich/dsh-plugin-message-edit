import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../plugin.client.js', import.meta.url), 'utf8');
const rule = selector => source.match(new RegExp(`'\\${selector}\\{([^}]*)\\}'`))?.[1] ?? '';

// DSH shows a message in its own bubble while it is being sent, and this
// plugin's bubble then takes its place: both must follow the same tokens.
test('settled user bubbles and the inline editor follow the DSH content font size', () => {
  for (const selector of ['.mtx-bubble', '.mtx-textarea']) {
    const css = rule(selector);
    assert.ok(css.includes('font-size:var(--dsh-content-font-size,14px)'), selector);
    assert.ok(css.includes('line-height:calc(22px + var(--dsh-content-font-delta,0px))'), selector);
    assert.doesNotMatch(css, /(font-size|line-height):\d/, selector);
  }
});

test('settled user bubbles and the inline editor use the surface of DSH\'s own bubble in both themes', () => {
  for (const selector of ['.mtx-bubble', '.mtx-editor']) {
    const css = rule(selector);
    assert.ok(css.includes('background:var(--dsw-specific-bubble,'), selector);
    assert.ok(css.includes('border-radius:var(--dsw-radius-xl,'), selector);
  }
  // The highlight of a message opened from the Versions tree ends on that surface.
  assert.doesNotMatch(source, /@keyframes mtx-flash-kf\{[^']*100%/);
});
