const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const handlers = new Map();
let dialogCalls = 0;
const original = Module._load;
Module._load = function (name, ...args) {
  if (name === 'electron') return {
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    dialog: {
      showMessageBox: async () => { dialogCalls++; throw Error('unexpected local-data prompt'); },
      showOpenDialog: async () => { dialogCalls++; throw Error('unexpected file prompt'); },
      showSaveDialog: async () => { dialogCalls++; throw Error('unexpected backup prompt'); },
    },
  };
  return original.call(this, name, ...args);
};
let registerNotesServerIpc;
try { ({ registerNotesServerIpc } = require('../dist/main/notesServer/ipc')); }
finally { Module._load = original; }

function harness({ setupComplete = false, failure, serverId = 'server' } = {}) {
  const local = { notes: [{ id: 'local', content: 'local text' }], tombstones: [], tree: {} };
  const remote = { instanceId: serverId, revision: 7, notes: [{ id: 'remote', content: 'server text' }], tombstones: [], tree: {} };
  const before = JSON.stringify({ local, remote });
  const calls = [];
  let completed, released = 0, reloaded = 0;
  const fail = () => { if (failure) throw Error(failure === 'drafts' ? 'saved drafts remain' : 'offline'); };
  registerNotesServerIpc({
    hosts: () => [],
    userData: '/unused',
    snapshot: async () => { calls.push('snapshot'); return local; },
    backup: async () => { calls.push('backup'); throw Error('backup must not run'); },
    freeze: async () => ({ release() { released++; }, reload() { reloaded++; } }),
    settings: {
      setupComplete, instanceId: setupComplete ? 'server' : undefined,
      completeSetup: async id => { calls.push(`complete:${id}`); completed = id; },
    },
    deployment: {
      health: async () => {
        calls.push('health'); if (failure === 'health') fail();
        return { instanceId: serverId, revision: 7 };
      },
      api: async (route, payload) => {
        calls.push(`api:${route}`); assert.equal(route, '/v1/workspace', 'connect must only read the server workspace');
        assert.equal(payload, undefined); if (failure === 'workspace') fail(); return remote;
      },
    },
    backend: {
      idle: async () => { calls.push('idle'); },
      assertNoDrafts() { calls.push('assertNoDrafts'); if (failure === 'drafts') fail(); },
      initialize: async () => { calls.push('initialize'); if (failure === 'initialize') fail(); },
      run: async (operation, mutation, refresh) => {
        calls.push('run'); assert.equal(mutation, false); assert.equal(refresh, true);
        if (failure === 'run') fail(); await operation();
      },
      ensureUpgraded: async () => { calls.push('ensureUpgraded'); if (failure === 'run') fail(); },
      reconnectDrafts: async () => { calls.push('reconnectDrafts'); if (failure === 'reconnectDrafts') fail(); },
    },
  });
  const event = { sender: { isDestroyed: () => false, send() {} } };
  return {
    action: action => handlers.get('notes-server:action')(event, action),
    calls, local, remote, before,
    state: () => ({ completed, released, reloaded }),
  };
}

for (const setupComplete of [false, true]) {
  test(`connect ${setupComplete ? 'reconnects' : 'adopts'} the server workspace without backup, import, or local-data prompts`, async () => {
    dialogCalls = 0;
    const h = harness({ setupComplete });
    assert.equal(await h.action('connect'), 'Connected to the Notes Server workspace.');
    assert.deepEqual(h.state(), { completed: 'server', released: 1, reloaded: 1 });
    assert.equal(h.calls.filter(call => call === 'reconnectDrafts').length, setupComplete ? 1 : 0);
    assert.equal(h.calls.filter(call => call === 'snapshot' || call === 'backup').length, 0);
    assert.deepEqual(h.calls.filter(call => call.startsWith('api:')), ['api:/v1/workspace']);
    assert.equal(dialogCalls, 0); assert.equal(JSON.stringify({ local: h.local, remote: h.remote }), h.before);
  });
}

for (const failure of ['health', 'workspace', 'initialize', 'run', 'reconnectDrafts', 'drafts']) {
  test(`connect ${failure} failure does not complete setup or mutate either dataset`, async () => {
    dialogCalls = 0;
    const h = harness({ setupComplete: failure === 'reconnectDrafts', failure });
    await assert.rejects(h.action('connect'), failure === 'drafts' ? /saved drafts/ : /offline/);
    assert.equal(h.state().completed, undefined); assert.equal(h.state().released, 1); assert.equal(h.state().reloaded, 0);
    assert.equal(h.calls.filter(call => call === 'snapshot' || call === 'backup').length, 0);
    assert.equal(dialogCalls, 0); assert.equal(JSON.stringify({ local: h.local, remote: h.remote }), h.before);
  });
}

test('connect rejects a changed server identity for an already completed profile', async () => {
  dialogCalls = 0;
  const h = harness({ setupComplete: true, serverId: 'different' });
  await assert.rejects(h.action('connect'), /database identity changed/);
  assert.equal(h.state().completed, undefined); assert.equal(h.state().released, 1); assert.equal(h.state().reloaded, 0);
  assert.equal(h.calls.includes('initialize'), false); assert.equal(dialogCalls, 0);
});

test('the retired migrate action is rejected before backup, prompts, network, or setup completion', async () => {
  dialogCalls = 0;
  const h = harness();
  await assert.rejects(h.action('migrate'), /Unknown server action/);
  assert.deepEqual(h.calls, []); assert.deepEqual(h.state(), { completed: undefined, released: 0, reloaded: 0 });
  assert.equal(dialogCalls, 0); assert.equal(JSON.stringify({ local: h.local, remote: h.remote }), h.before);
});

test('restart cancels network waits before draining and never bypasses unfinished writes', async () => {
  for (const blocked of [false, true]) {
    const order = [];
    registerNotesServerIpc({ settings: {}, hosts: () => [],
      deployment: { cancel() { order.push('cancel'); }, control: async () => { order.push('restart'); return 'done'; } },
      backend: { idle: async () => { order.push('idle'); if (blocked) throw Error('still finishing'); }, ensureUpgraded: async () => { order.push('ensureUpgraded'); } },
    });
    const event = { sender: { isDestroyed: () => false, send() {} } };
    const action = handlers.get('notes-server:action')(event, 'restart');
    if (blocked) {
      await assert.rejects(action, /still finishing/);
      // The busy flag is released after failure, so a retry remains possible.
      await assert.rejects(handlers.get('notes-server:action')(event, 'restart'), /still finishing/);
      assert.deepEqual(order, ['cancel', 'idle', 'cancel', 'idle']);
    } else {
      assert.equal(await action, 'done');
      assert.deepEqual(order, ['cancel', 'idle', 'restart', 'ensureUpgraded']);
    }
  }
});
