const test = require('node:test');
const assert = require('node:assert/strict');
const {statement, parseProfile, execute} = require('../dist/main/sql/mysqlPanel');
const {splitMysqlScript} = require('../dist/main/sql/mysqlScript');

test('MySQL client delimiters protect routine bodies, comments and strings', () => {
  const body = "CREATE PROCEDURE p() BEGIN SELECT 'a;$$'; /* $$ */ SELECT 2; END";
  const sql = '-- test\r\nDELIMITER $$\r\n' + body + '$$\nDELIMITER ;\nCALL p(); DROP PROCEDURE p(); # done';
  assert.deepEqual(splitMysqlScript(statement('script', sql)), [body, 'CALL p()', 'DROP PROCEDURE p()']);
  assert.throws(() => splitMysqlScript("SELECT 1; SELECT 'unfinished"));
  assert.throws(() => splitMysqlScript('DELIMITER '));
});

test('MySQL scripts use one session, drain capped results and stop on error', async t => {
  const {EventEmitter} = require('node:events');
  const calls = [];
  const connect = t.mock.method(require('mysql2'), 'createConnection', () => {
    const db = new EventEmitter();
    db.destroy = () => {};
    db.query = sql => {
      calls.push(sql);
      const q = new EventEmitter();
      queueMicrotask(() => {
        if (sql === 'BAD') q.emit('error', {errno:1064});
        else if (sql.startsWith('SELECT')) {
          q.emit('fields', [{name:'n'}]);
          q.emit('result', [sql.slice(-1)]);
          q.emit('result', [0]);
        } else q.emit('result', {affectedRows:0});
        q.emit('end');
      });
      return q;
    };
    return db;
  });
  const run = sql => execute({mode:'tcp'}, sql, new AbortController().signal, 1, true);
  const grid = await run('SELECT 1; SELECT 2; COMMIT;');
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(grid, {columns:['n'], rows:[['2']], more:true});
  await assert.rejects(run('BEGIN; BAD; COMMIT'), /Statement 2 of 3: MySQL error 1064/);
  assert.deepEqual(calls, ['SELECT 1','SELECT 2','COMMIT','BEGIN','BAD']);
});

test('MySQL quotes identifiers and bounds pagination', () => {
  assert.equal(statement('content','a`b',2), 'SELECT * FROM `a``b` LIMIT 101 OFFSET 200');
  for (const page of [-1,0.5,Infinity,'1']) assert.throws(() => statement('content','x',page));
  assert.throws(() => statement('query',' '.repeat(10)));
  assert.throws(() => statement('query','x'.repeat(100001)));
  assert.throws(() => statement('other','x'));
});

test('MySQL profile requires pinned SSH and valid ports', () => {
  const p = {sshHost:'example',sshPort:22,sshUser:'user',fingerprint:'SHA256:'+'a'.repeat(43),
    keyPath:__filename,host:'localhost',port:3306,user:'user',password:'test',database:'test'};
  assert.deepEqual(parseProfile(JSON.stringify(p)),p);
  for (const change of [{sshPort:-1},{port:65536},{fingerprint:''},{keyPath:'relative'}])
    assert.throws(() => parseProfile(JSON.stringify({...p,...change})));
});

test('Login defaults, key selection and invalid input', () => {
  const {loginProfile} = require('../dist/main/sql/mysqlPanel');
  const input = {mode:'ssh', user:'reader', host:'localhost', sshUser:'user', sshHost:'example'};
  const p = loginProfile(input, __filename);
  assert.equal(p.keyPath, __filename);
  assert.equal(p.port,3306);
  assert.equal(p.sshPort,22);
  assert.equal(loginProfile({...input,sshPassword:'test'}).keyPath,'');
  assert.equal(loginProfile({...input,mode:'tcp'}).sshHost,'');
  for (const change of [{port:'0'},{sshPort:'65536'},{host:''},{sshUser:''},{mode:'x'},{timezone:'invalid'}])
    assert.throws(() => loginProfile({...input,...change}));
});

test('MySQL cancellation before opening a socket', async () => {
  await assert.rejects(execute({},'SELECT 1',AbortSignal.abort()), /Cancelled/);
});
