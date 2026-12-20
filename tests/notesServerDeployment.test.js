const test = require('node:test');
const assert = require('node:assert/strict');
const { NotesServerDeployment } = require('../dist/main/notesServer/deployment');
const { NotesServerConnection } = require('../dist/main/notesServer/connection');

function settings(overrides = {}) {
  return { setupComplete: true, identity: 'profile', instanceId: 'instance', endpoint: () => ({}), ...overrides };
}

test('API reuses SSH and config, discards failed sessions, and reconnects after cancellation', async t => {
  let opens = 0, reads = 0, executions = 0, closed = 0, fail = false;
  t.mock.method(NotesServerConnection, 'open', async (_endpoint, signal) => {
    opens++;
    const connection = {
      usable: true,
      exec: async () => { executions++; return '/home/test'; },
      read: async () => { reads++; return Buffer.from(JSON.stringify({ port: 47831, token: 'a'.repeat(64) })); },
      api: async () => { if (fail) throw new Error('disconnected'); return { ok: true }; },
      close: () => { closed++; connection.usable = false; },
    };
    signal.addEventListener('abort', connection.close, { once: true });
    return connection;
  });
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.91', false);
  t.after(() => deployment.cancel());
  await deployment.api('/v1/health'); await deployment.api('/v1/workspace');
  assert.deepEqual([opens, reads, executions], [1, 1, 1]);
  fail = true; await assert.rejects(deployment.api('/v1/transactions', {}), /disconnected/);
  assert.equal(closed, 1);
  fail = false; await deployment.api('/v1/health'); assert.equal(opens, 2);
  deployment.cancel(); await deployment.api('/v1/health'); assert.equal(opens, 3);
});

test('cancelling an in-flight connection never silently opens a replacement', async t => {
  let release;
  let opens = 0;
  t.mock.method(NotesServerConnection, 'open', () => { opens++; return new Promise(resolve => { release = resolve; }); });
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.91', false);
  const request = deployment.api('/v1/health');
  deployment.cancel();
  release({ usable: false, close() {}, exec: async () => '/home/test', read: async () => Buffer.from(JSON.stringify({ port: 47831, token: 'a'.repeat(64) })) });
  await assert.rejects(request, /cancelled/);
  assert.equal(opens, 1);
});

test('a newer desktop automatically upgrades only its matching older server and verifies identity', async t => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', false);
  let health = { version: '0.3.90', protocol: 1, instanceId: 'instance', revision: 12 };
  let upgrades = 0;
  t.mock.method(deployment, 'api', async () => health);
  t.mock.method(deployment, 'deploy', async () => { upgrades++; health = { ...health, notesSchema: 2, version: '0.3.105' }; });
  assert.equal((await deployment.health()).version, '0.3.105');
  await deployment.health(); assert.equal(upgrades, 1);
});

test('automatic upgrades never downgrade or replace an unknown database', async t => {
  for (const remote of [
    { version: '0.3.106', instanceId: 'instance' }, { version: '0.3.105', instanceId: 'instance' },
    { version: '0.3.90', instanceId: 'different' }, { version: 'development', instanceId: 'instance' },
  ]) {
    const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', false);
    t.mock.method(deployment, 'api', async () => ({ protocol: 1, revision: 1, ...remote }));
    t.mock.method(deployment, 'deploy', async () => { assert.fail('Unexpected deployment'); });
    await deployment.health();
  }
});

test('automatic upgrades require completed setup and a persisted server identity', async t => {
  for (const overrides of [{ setupComplete: false }, { instanceId: undefined }]) {
    const deployment = new NotesServerDeployment(settings(overrides), '/unused', '0.3.105', false);
    t.mock.method(deployment, 'api', async () => ({ version: '0.3.90', protocol: 1, instanceId: 'instance', revision: 12 }));
    t.mock.method(deployment, 'deploy', async () => { assert.fail('Unexpected deployment before setup is complete'); });
    assert.equal((await deployment.health()).version, '0.3.90');
  }
});

test('automatic upgrade verification rejects a changed database identity', async t => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', false);
  let upgraded = false;
  t.mock.method(deployment, 'api', async () => upgraded
    ? { version: '0.3.105', protocol: 1, notesSchema: 2, instanceId: 'different', revision: 12 }
    : { version: '0.3.90', protocol: 1, instanceId: 'instance', revision: 12 });
  t.mock.method(deployment, 'deploy', async () => { upgraded = true; });
  await assert.rejects(deployment.health(), /upgrade verification failed/);
});

test('failed automatic upgrades fail closed and only retry when forced', async t => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', false);
  t.mock.method(deployment, 'api', async () => ({ version: '0.3.90', protocol: 1, instanceId: 'instance', revision: 12 }));
  let upgrades = 0;
  t.mock.method(deployment, 'deploy', async () => { upgrades++; throw new Error('backup failed'); });
  await assert.rejects(deployment.health(), /backup failed/);
  await assert.rejects(deployment.health(), /upgrade required/);
  assert.equal(upgrades, 1);
  await assert.rejects(deployment.health(0, true), /backup failed/);
  assert.equal(upgrades, 2);
});

test('schema-compatible rollback restores the program without overwriting newer note commits', async () => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', false);
  const base = '/home/test/.local/share/service-manager-notes';
  const commands = [];
  const connection = {
    exec: async command => { commands.push(command); return commands.length === 1 ? 'yes' : ''; },
    read: async () => Buffer.from(JSON.stringify({ previous: `${base}/releases/old`, backup: `${base}/data/backups/upgrade.sqlite3`, config: '{}', unit: 'old', preserveDatabase: true })),
    write: async () => {},
  };
  await deployment.restoreUpgrade(connection, base);
  assert.ok(commands.some(command => command.includes('systemctl --user stop')));
  assert.ok(commands.some(command => command.includes('ln -sfn')));
  assert.ok(commands.every(command => !command.includes('cp --') && !command.includes('notes.sqlite3-wal')));
});

test('Vault upgrades an older format even when the server release version matches', async t => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', true);
  let health = { version: '0.3.105', protocol: 1, notesSchema: 2, instanceId: 'instance', revision: 12 };
  let upgrades = 0;
  t.mock.method(deployment, 'api', async () => health);
  t.mock.method(deployment, 'deploy', async () => { upgrades++; health = { ...health, notesSchema: 2, vaultSchema: 2 }; });
  assert.equal((await deployment.health(2)).vaultSchema, 2);
  await deployment.health(2);
  assert.equal(upgrades, 1);
});

test('Vault capability checks fail closed without downgrading or replacing another database', async t => {
  for (const remote of [
    { version: '0.3.106', instanceId: 'instance' },
    { version: '0.3.105', instanceId: 'other' },
    { version: 'development', instanceId: 'instance' },
  ]) {
    const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', true);
    t.mock.method(deployment, 'api', async () => ({ protocol: 1, revision: 1, ...remote }));
    t.mock.method(deployment, 'deploy', async () => assert.fail('Unexpected deployment'));
    await assert.rejects(deployment.health(2), /remote Vault format is outdated/);
  }
});

test('Vault refuses writes if a same-version upgrade still lacks the required format', async t => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.105', true);
  let upgrades = 0;
  t.mock.method(deployment, 'api', async () => ({ version: '0.3.105', protocol: 1, notesSchema: 2, instanceId: 'instance', revision: 12 }));
  t.mock.method(deployment, 'deploy', async () => { upgrades++; });
  await assert.rejects(deployment.health(2), /remote Vault format is outdated/);
  await assert.rejects(deployment.health(2), /remote Vault format is outdated/);
  assert.equal(upgrades, 1);
});

test('startup diagnostics identify the busy Vault deployment without recording private data', async t => {
  const events = [];
  const writer = { async record(scope, event, context, level) { events.push({ scope, event, ...context, level }); } };
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.91', false, writer);
  let rejectOpen;
  t.mock.method(NotesServerConnection, 'open', () => new Promise((_, reject) => { rejectOpen = reject; }));
  const deploying = deployment.deploy('vault');
  await assert.rejects(deployment.health(0, true, 'startup'), /already running/);
  rejectOpen(new Error('authentication failed: sensitive-value'));
  await assert.rejects(deploying, /authentication/);
  const blocked = events.find(e => e.event === 'blocked');
  assert.equal(blocked.source, 'startup');
  assert.equal(blocked.activeSource, 'vault');
  assert.equal(blocked.activeOperation, 'deploy');
  const failure = events.find(e => e.id === blocked.activeId && e.event === 'failed');
  assert.equal(failure.reason, 'authentication');
  assert.equal(failure.level, 'error');
  assert.ok(failure.durationMs >= 0);
  assert.doesNotMatch(JSON.stringify(events), /sensitive-value/);
});

test('health logs only numeric versions and tolerates log write failures', async () => {
  const events = [];
  const writer = { async record(scope, event, context, level) {
    events.push({ scope, event, ...context, level });
    throw Error('disk full');
  } };
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.91', false, writer);
  for (const version of ['0.3.91', 'private-value']) {
    deployment.api = async () => ({ protocol: 1, instanceId: 'instance', revision: 1, notesSchema: 2, version });
    await deployment.health(0, true, 'startup');
  }
  assert.deepEqual(events.filter(e => e.event === 'version').map(e => e.remoteVersion), ['0.3.91', 'unknown']);
  assert.ok(events.every(e => e.scope === 'notes-server' && e.level === 'info'));
  assert.doesNotMatch(JSON.stringify(events), /private-value/);
});

test('UI-only updates reuse both legacy and explicitly compatible servers', async () => {
  for (const remote of [{ version: '0.3.104' }, { version: '0.3.108' }, { version: '0.3.103', notesSchema: 2 }]) {
    const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.109', false);
    deployment.api = async () => ({ ...remote, protocol: 1, revision: 1, instanceId: 'instance', vaultSchema: 3 });
    deployment.deploy = async () => assert.fail('Unexpected deployment');
    await deployment.health(0, true, 'startup');
    await deployment.health(3);
  }
});

test('startup waits for a Vault upgrade and verifies the new capabilities without deploying twice', async () => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.109', false);
  let health = { protocol: 1, revision: 1, instanceId: 'instance', version: '0.3.108', vaultSchema: 2 };
  let upgrades = 0;
  deployment.api = async () => health;
  deployment.deploy = async () => {
    upgrades++;
    await new Promise(resolve => setImmediate(resolve));
    health = { ...health, version: '0.3.109', notesSchema: 2, vaultSchema: 3 };
  };
  const results = await Promise.all([deployment.health(3), deployment.health(0, true, 'startup')]);
  assert.deepEqual(results.map(result => result.version), ['0.3.109', '0.3.109']);
  assert.equal(upgrades, 1);
});

test('cancellation prevents queued health checks from reopening SSH', async () => {
  const deployment = new NotesServerDeployment(settings(), '/unused', '0.3.109', false);
  deployment.api = async () => assert.fail('Unexpected connection');
  const check = deployment.health();
  deployment.cancel();
  await assert.rejects(check, /cancelled/);
});
