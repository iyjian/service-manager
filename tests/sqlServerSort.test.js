const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const model = import(pathToFileURL(require.resolve('../dist/renderer/models/sqlServerSort.js')).href);

test('sort cycles per column and restores the original on third click', async () => {
  const {nextSqlSort} = await model;
  const first = nextSqlSort(undefined, 1);
  assert.equal(first.direction, 'ASC');
  const second = nextSqlSort(first, 1);
  assert.equal(second.direction, 'DESC');
  assert.equal(nextSqlSort(second, 1), undefined);
  assert.deepEqual(nextSqlSort(second, 2), {column:2, direction:'ASC'});
});

test('server orders all rows before applying result limit', async () => {
  const {sortableSelect} = await model;
  const db = new (require('better-sqlite3'))(':memory:');
  try {
    const sql = 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<150) SELECT n, n*2 AS cost FROM t ORDER BY n LIMIT 100;';
    const sorted = sortableSelect(sql)({column:1, direction:'DESC'});
    const rows = db.prepare(sorted).all();
    assert.equal(rows.length, 100);
    assert.equal(rows[0].cost, 300);
    assert.equal(rows[99].cost, 102);
  } finally { db.close(); }
});

test('preserves window and nested ordering and ignores comments and strings', async () => {
  const {sortableSelect} = await model;
  const sql = "SELECT rank() OVER (ORDER BY id), 'limit; order by' FROM (SELECT id FROM t ORDER BY id LIMIT 10) q -- comment";
  assert.equal(sortableSelect(sql + '\nORDER BY id LIMIT 5,10; -- end')({column:0,direction:'ASC'}),
    sql + '\nORDER BY 1 ASC\nLIMIT 5,10');
  assert.equal(sortableSelect(sql)({column:1,direction:'DESC'}), sql + '\nORDER BY 2 DESC');
});

test('does not replay scripts, writes or locking reads', async () => {
  const {sortableSelect} = await model;
  for (const sql of ['SELECT 1; DELETE FROM t', 'SELECT 1; SELECT 2', 'CALL p()', 'SELECT * FROM t FOR UPDATE',
    'WITH q AS (SELECT 1) DELETE FROM t', 'SELECT 1 INTO @n', 'SELECT 1 /*! LIMIT 1 */']) {
    assert.equal(sortableSelect(sql), undefined);
  }
});
