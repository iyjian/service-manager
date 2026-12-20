const test = require('node:test');
const assert = require('node:assert/strict');
const {statement, parseProfile, execute} = require('../dist/main/sql/mysqlPanel');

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
