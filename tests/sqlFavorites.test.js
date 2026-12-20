const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

test('SQL login lists Development first and selects it without auto-login', () => {
  const read = name => readFileSync(path.join(__dirname, '../dist/renderer/pages', name), 'utf8');
  const login = read('mysqlLogin.js');
  assert.match(login, /for \(const id of \['development', 'production'\]\)/);
  assert.match(login, /function selectDefault\(\)[\s\S]*choose\('development'\);/);
  assert.match(read('sqlPage.js'), /if \(this.choosing \|\| this.chooser.dataset.remote\) \{\s*this.favorites.selectDefault\(\);\s*return;/);
});
