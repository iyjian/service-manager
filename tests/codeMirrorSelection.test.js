const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');

// CodeMirror draws the selection on .cm-selectionLayer at z-index:-1, BELOW
// line backgrounds, and hides the native ::selection. An opaque .cm-activeLine
// background therefore erases the select-all (Ctrl/Cmd+A) highlight on the
// cursor line. Every editor must theme the active line and selection through
// the shared --cm-active-line-bg / --cm-selection-bg contract in tailwind.css,
// and the active-line color must stay translucent so the selection shows
// through. These tests fail if a future editor reintroduces the bug.

const rendererDir = path.join(__dirname, '..', 'src', 'renderer');

function ruleBlocks(css) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(re)) {
    blocks.push({ selector: match[1].trim(), body: match[2] });
  }
  return blocks;
}

function alphaOf(color) {
  const value = color.trim();
  if (value === 'transparent') return 0;
  const slash = value.match(/\/\s*([\d.]+%?)\s*\)/);
  const rgba = value.match(/rgba?\([^)]*,\s*([\d.]+%?)\s*\)/);
  const raw = (slash && slash[1]) || (rgba && rgba[1]);
  if (raw === undefined) return 1; // opaque hex / rgb() without alpha
  const num = parseFloat(raw);
  return raw.endsWith('%') ? num / 100 : num;
}

test('a single shared contract themes every CodeMirror active line and selection', async () => {
  const css = await readFile(path.join(rendererDir, 'tailwind.css'), 'utf8');
  assert.match(css, /:root\s*\{[^}]*--cm-active-line-bg:[^}]*--cm-selection-bg:/);
  assert.match(css, /\.cm-editor \.cm-activeLine\s*\{\s*background-color:\s*var\(--cm-active-line-bg\);\s*\}/);
  assert.match(css, /\.cm-editor \.cm-selectionBackground\s*\{\s*background-color:\s*var\(--cm-selection-bg\)\s*!important;\s*\}/);
});

test('the contract survives the Tailwind build (not purged from the compiled stylesheet)', async () => {
  const compiled = await readFile(path.join(__dirname, '..', 'dist', 'renderer', 'tailwind.css'), 'utf8');
  assert.match(compiled, /\.cm-editor \.cm-activeLine\{background-color:var\(--cm-active-line-bg\)\}/);
  assert.match(compiled, /\.cm-editor \.cm-selectionBackground\{background-color:var\(--cm-selection-bg\)!important\}/);
  assert.match(compiled, /--cm-active-line-bg:/);
  assert.match(compiled, /--cm-selection-bg:/);
});

test('every active-line override stays translucent so the selection shows through', async () => {
  const css = await readFile(path.join(rendererDir, 'tailwind.css'), 'utf8');
  const definitions = [...css.matchAll(/--cm-active-line-bg:\s*([^;]+);/g)];
  assert.ok(definitions.length >= 1, 'expected at least the :root active-line default');
  for (const [, value] of definitions) {
    const alpha = alphaOf(value);
    assert.ok(alpha < 1, `--cm-active-line-bg must be translucent, got opaque "${value.trim()}"`);
  }
});

test('no editor writes a background on .cm-activeLine outside the shared contract', async () => {
  const css = await readFile(path.join(rendererDir, 'tailwind.css'), 'utf8');
  for (const { selector, body } of ruleBlocks(css)) {
    if (!/\.cm-activeLine\b/.test(selector)) continue;
    if (/\.cm-activeLineGutter/.test(selector) || /:not\(/.test(selector)) continue;
    assert.match(
      body,
      /background-color:\s*var\(--cm-active-line-bg\)/,
      `rule "${selector}" must route the active-line background through --cm-active-line-bg`,
    );
  }
});

test('every selection background routes through the shared variable with !important', async () => {
  const css = await readFile(path.join(rendererDir, 'tailwind.css'), 'utf8');
  const selectionRules = ruleBlocks(css).filter(({ selector }) => /\.cm-selectionBackground/.test(selector));
  assert.ok(selectionRules.length >= 1, 'expected the shared selection rule');
  for (const { selector, body } of selectionRules) {
    assert.match(
      body,
      /background-color:\s*var\(--cm-selection-bg\)\s*!important/,
      `rule "${selector}" must use var(--cm-selection-bg) !important to beat CodeMirror's focused rule`,
    );
  }
});

test('the service command editor defers active line and selection to the shared contract', async () => {
  const renderer = await readFile(path.join(rendererDir, 'renderer.ts'), 'utf8');
  const theme = renderer.match(/const serviceCommandEditorTheme = EditorView\.theme\(\{[\s\S]*?\}, \{ dark: false \}\);/);
  assert.ok(theme, 'serviceCommandEditorTheme should exist');
  assert.doesNotMatch(theme[0], /\.cm-activeLine'/);
  assert.doesNotMatch(theme[0], /\.cm-selectionBackground'/);
});