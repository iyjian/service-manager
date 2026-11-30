const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createS3SharedAppData,
  mergeS3SharedAppData,
  parseS3SharedAppData,
  stageS3SharedAppDataForLocalApply,
} = require('../dist/main/s3/s3DataMerge');

function host(overrides = {}) {
  return {
    id: 'host-1',
    name: 'Development',
    sshHost: 'dev.example.test',
    sshPort: 22,
    username: 'developer',
    authType: 'privateKey',
    privateKey: 'PRIVATE KEY',
    privateKeyPath: '/Users/local/.ssh/id_ed25519',
    jumpHosts: [],
    forwards: [{
      id: 'forward-1',
      name: 'Web',
      localHost: '127.0.0.1',
      localPort: 8080,
      remoteHost: '127.0.0.1',
      remotePort: 80,
      autoStart: true,
    }],
    services: [{
      id: 'service-1',
      name: 'API',
      startCommand: 'pnpm start',
      port: 3000,
      forwardLocalPort: 33000,
      pid: 12345,
    }],
    ...overrides,
  };
}

function proxy(overrides = {}) {
  return {
    settings: {
      startOnLaunch: true,
      mode: 'rule',
      mixedPort: 7890,
      tunEnabled: true,
      systemProxyEnabled: true,
      selectedProxies: { Main: 'Hong Kong' },
      customRules: [{ id: 'rule-1', type: 'DOMAIN', value: 'example.com', target: 'DIRECT' }],
      ...overrides,
    },
    subscriptionYaml: 'proxies: []\n',
  };
}

function data(overrides = {}) {
  return createS3SharedAppData({
    hosts: [host()],
    proxy: proxy(),
    ...overrides,
  });
}

test('shared settings projection strips device-only Host, Forward, Service, Proxy, and unrelated fields', () => {
  const shared = createS3SharedAppData({
    hosts: [host()],
    unrelated: { content: 'must-not-sync' },
    proxy: proxy(),
    kubernetes: { selectedContext: 'must-not-sync' },
  });

  assert.equal(shared.schemaVersion, 2);
  assert.equal(shared.hosts.items[0].privateKeyPath, undefined);
  assert.equal(shared.hosts.items[0].forwards[0].autoStart, undefined);
  assert.equal(shared.hosts.items[0].services[0].pid, undefined);
  assert.equal(shared.proxy.settings.startOnLaunch, undefined);
  assert.equal(shared.proxy.settings.mixedPort, undefined);
  assert.equal(shared.proxy.settings.tunEnabled, undefined);
  assert.equal(shared.proxy.settings.systemProxyEnabled, undefined);
  assert.equal(shared.kubernetes, undefined);
  assert.equal(shared.unrelated, undefined);
  assert.match(JSON.stringify(shared), /PRIVATE KEY/);
  assert.doesNotMatch(
    JSON.stringify(shared),
    /privateKeyPath|autoStart|"pid"|startOnLaunch|mixedPort|tunEnabled|systemProxyEnabled|must-not-sync/,
  );
});

test('strict shared settings parsing rejects malformed settings', () => {
  const shared = data();
  assert.throws(() => parseS3SharedAppData({ ...shared, schemaVersion: 1 }), /invalid/);
  assert.throws(() => parseS3SharedAppData({ ...shared, hosts: { schemaVersion: 1, items: [{}] } }), /Host 1/);
  assert.throws(() => parseS3SharedAppData({ ...shared, proxy: { schemaVersion: 1, settings: { mode: 'invalid' } } }), /invalid/);

  const duplicate = data();
  duplicate.hosts.items.push({ ...duplicate.hosts.items[0] });
  assert.throws(() => parseS3SharedAppData(duplicate), /duplicate ID/);
});

test('three-way settings merge combines independent Hosts and Proxy edits', () => {
  const base = data();
  const local = data({ hosts: [host({ name: 'Local Host' })] });
  const cloud = data({ proxy: proxy({ mode: 'global' }) });

  const result = mergeS3SharedAppData({ base, local, cloud });

  assert.equal(result.data.hosts.items[0].name, 'Local Host');
  assert.equal(result.data.proxy.settings.mode, 'global');
  assert.deepEqual(result.discardedLocalSections, []);
});

test('singleton settings sections accept one-sided edits but cloud wins true divergence', () => {
  const base = data();
  const localOnly = data({ hosts: [host({ name: 'Local name' })] });
  const unchangedCloud = data();
  const localResult = mergeS3SharedAppData({ base, local: localOnly, cloud: unchangedCloud });
  assert.equal(localResult.data.hosts.items[0].name, 'Local name');
  assert.deepEqual(localResult.discardedLocalSections, []);

  const changedCloud = data({ hosts: [host({ name: 'Cloud name' })] });
  const conflictResult = mergeS3SharedAppData({ base, local: localOnly, cloud: changedCloud });
  assert.equal(conflictResult.data.hosts.items[0].name, 'Cloud name');
  assert.deepEqual(conflictResult.discardedLocalSections, ['hosts']);
});

test('settings without a merge base accept cloud over meaningful local divergence', () => {
  const local = data({ hosts: [host({ name: 'Unbased Local' })] });
  const cloud = data({ hosts: [host({ name: 'Canonical Cloud' })] });
  const merged = mergeS3SharedAppData({ local, cloud });
  assert.equal(merged.data.hosts.items[0].name, 'Canonical Cloud');
  assert.deepEqual(merged.discardedLocalSections, ['hosts']);

  const emptyLocal = data({ hosts: [] });
  const pulled = mergeS3SharedAppData({ local: emptyLocal, cloud });
  assert.equal(pulled.data.hosts.items[0].name, 'Canonical Cloud');
  assert.deepEqual(pulled.discardedLocalSections, []);
});

test('unchanged local settings follow cloud edits without a conflict', () => {
  const base = data();
  const cloud = data({
    hosts: [host({ name: 'Cloud Host' })],
    proxy: proxy({ mode: 'global' }),
  });
  const merged = mergeS3SharedAppData({ base, local: base, cloud });
  assert.deepEqual(merged.data, cloud);
  assert.deepEqual(merged.discardedLocalSections, []);
});

test('staged local apply overlays device-only values and never accepts them from cloud', () => {
  const cloud = data({
    hosts: [host({
      privateKeyPath: '/remote/path',
      forwards: [{ ...host().forwards[0], autoStart: false }],
      services: [{ ...host().services[0], pid: 99999 }],
    })],
    proxy: proxy({
      startOnLaunch: false,
      mixedPort: 9999,
      tunEnabled: false,
      systemProxyEnabled: false,
    }),
  });
  const stage = stageS3SharedAppDataForLocalApply(cloud, {
    hosts: [host()],
    proxy: proxy({ mode: 'global' }),
  });

  assert.equal(stage.hosts[0].privateKeyPath, '/Users/local/.ssh/id_ed25519');
  assert.equal(stage.hosts[0].forwards[0].autoStart, true);
  assert.equal(stage.hosts[0].services[0].pid, 12345);
  assert.equal(stage.proxy.settings.startOnLaunch, true);
  assert.equal(stage.proxy.settings.mixedPort, 7890);
  assert.equal(stage.proxy.settings.tunEnabled, true);
  assert.equal(stage.proxy.settings.systemProxyEnabled, true);
  assert.equal(stage.proxy.settings.mode, 'rule');

  stage.hosts[0].name = 'mutated';
  stage.proxy.settings.customRules[0].value = 'mutated.example';
  assert.equal(cloud.hosts.items[0].name, 'Development');
  assert.equal(cloud.proxy.settings.customRules[0].value, 'example.com');
});

test('SSH agent forwarding opt-out survives cloud projection, parsing and local restore', () => {
  const shared = data({ hosts: [host({ forwardAgent: false })] });
  assert.equal(shared.hosts.items[0].forwardAgent, false);
  assert.equal(parseS3SharedAppData(shared).hosts.items[0].forwardAgent, false);
  const restored = stageS3SharedAppDataForLocalApply(shared, { hosts: [host()], proxy: proxy() });
  assert.equal(restored.hosts[0].forwardAgent, false);
  shared.hosts.items[0].forwardAgent = 'false';
  assert.throws(() => parseS3SharedAppData(shared), /Invalid SSH agent/);
});
