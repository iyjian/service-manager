const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, rm, stat, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  S3SyncRuntime,
  createS3LocalRecoverySnapshot,
  decryptS3LocalRecovery,
  encryptS3LocalRecovery,
  measureBoundedJsonBytes,
  serializeEncryptedS3LocalRecovery,
  validateS3SyncSettingsDraft,
} = require('../dist/main/s3/s3Sync');
const { createS3SharedAppData } = require('../dist/main/s3/s3DataMerge');
const {
  buildS3V4HeadObjectUrl,
  buildS3V4ManifestObjectUrl,
  decryptS3ManifestV4,
  getS3SyncEncryptionKeyId,
} = require('../dist/main/s3/s3SyncV4');

const ACCESS_KEY = 'AKIDEXAMPLE';
const SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const SYNC_KEY = Buffer.alloc(32, 0x5a).toString('base64url');
const ENDPOINT = 'https://s3.example.test';
const BUCKET = 'example-bucket';
const BUCKET_URL = `${ENDPOINT}/${BUCKET}`;
const T0 = '2026-07-18T04:05:06.000Z';
const T1 = '2026-07-18T05:05:06.000Z';

function fakeProtector() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`protected:${value}`, 'utf8'),
    decryptString: (value) => {
      const text = value.toString('utf8');
      if (!text.startsWith('protected:')) throw new Error('unreadable');
      return text.slice('protected:'.length);
    },
  };
}

function settingsDraft(overrides = {}) {
  return {
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: 'us-east-1',
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    ...overrides,
  };
}

function host(id, name, overrides = {}) {
  return {
    id,
    name,
    sshHost: 'host.example.test',
    sshPort: 22,
    username: 'developer',
    authType: 'password',
    password: 'host-password',
    jumpHosts: [],
    forwards: [],
    services: [],
    ...overrides,
  };
}

function note(id, content) {
  return {
    id,
    name: `Note ${id}`,
    content,
    language: 'markdown',
    tags: ['shared'],
    createdAt: T0,
    updatedAt: T0,
  };
}

function sharedData(hosts = [], proxyOverrides = {}) {
  const { subscriptionYaml, ...settings } = proxyOverrides;
  return createS3SharedAppData({
    hosts,
    proxy: {
      settings: {
        mode: 'rule',
        customRules: [],
        ...settings,
      },
      ...(subscriptionYaml !== undefined ? { subscriptionYaml } : {}),
    },
  });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function png(width = 320, height = 180) {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'service-manager-s3-sync-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeConfiguredSettings(directory, clientId, overrides = {}) {
  const protector = fakeProtector();
  await writeFile(path.join(directory, 's3-sync.json'), JSON.stringify({
    schemaVersion: 6,
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: 'us-east-1',
    clientId,
    encryptedAccessKeyId: protector.encryptString(ACCESS_KEY).toString('base64'),
    encryptedSecretAccessKey: protector.encryptString(SECRET_KEY).toString('base64'),
    encryptedSyncEncryptionKey: protector.encryptString(SYNC_KEY).toString('base64'),
    ...overrides,
  }));
}

function createRevisionFactory(clientId) {
  let revision = 0;
  return () => `${clientId}-revision-${++revision}`;
}

async function createRuntime(t, options) {
  const userDataPath = await temporaryDirectory(t);
  await writeConfiguredSettings(userDataPath, options.clientId, options.persistedSettings);
  const state = { data: clone(options.data), applied: [] };
  const syncStates = [];
  const startupStates = [];
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    onDiagnostic: options.onDiagnostic,
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => {
      options.onSnapshotProvider?.();
      return clone(state.data);
    },
    snapshotApplier: async (data, expectedLocal) => {
      if (options.snapshotApplier) {
        return options.snapshotApplier({ data, expectedLocal, state });
      }
      state.data = clone(data);
      state.applied.push(clone(data));
    },
    fetchImpl: options.fetchImpl,
    now: options.now ?? (() => new Date(T0)),
    createRevision: options.createRevision ?? createRevisionFactory(options.clientId),
    createClientId: () => options.clientId,
    createRandomBytes: options.createRandomBytes ?? ((size) => Buffer.alloc(size, size)),
    onStateChanged: (next) => {
      const snapshot = clone(next);
      syncStates.push(snapshot);
      options.onStateChanged?.(snapshot);
    },
    onStartupStateChanged: (next) => {
      const snapshot = clone(next);
      startupStates.push(snapshot);
      options.onStartupStateChanged?.(snapshot);
    },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  t.after(() => runtime.shutdown());
  return { runtime, state, syncStates, startupStates, userDataPath };
}

async function waitFor(predicate, message, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class MemoryS3 {
  constructor() {
    this.calls = [];
    this.objects = new Map();
    this.nextEtag = 1;
    this.fetch = this.fetch.bind(this);
  }

  get headUrl() {
    return buildS3V4HeadObjectUrl(ENDPOINT, BUCKET);
  }

  get head() {
    return this.objects.get(this.headUrl);
  }

  async fetch(url, options = {}) {
    const request = {
      url: String(url),
      method: options.method ?? 'GET',
      headers: new Headers(options.headers),
      body: options.body,
    };
    this.calls.push(request);
    if (options.signal?.aborted) throw new Error('aborted request');

    if (request.method === 'GET') {
      const object = this.objects.get(request.url);
      if (!object) return new Response('', { status: 404 });
      return new Response(object.body, {
        status: 200,
        headers: { etag: object.etag },
      });
    }

    if (request.method !== 'PUT') return new Response('', { status: 405 });
    const ifMatch = request.headers.get('if-match');
    const ifNoneMatch = request.headers.get('if-none-match');
    const current = this.objects.get(request.url);
    if (ifNoneMatch === '*' && current) return new Response('', { status: 412 });
    if (ifMatch !== null && (!current || current.etag !== ifMatch)) {
      return new Response('', { status: 412 });
    }
    const etag = `"memory-etag-${this.nextEtag++}"`;
    this.objects.set(request.url, { body: String(request.body ?? ''), etag });
    return new Response('', { status: 200, headers: { etag } });
  }
}

test('S3 runtime keeps Notes image upload and load on the configured private target', async (t) => {
  const s3 = new MemoryS3();
  const work = await createRuntime(t, {
    clientId: 'notes-image-client',
    data: sharedData(),
    fetchImpl: s3.fetch,
  });
  const source = png(640, 360);
  const uploaded = await work.runtime.uploadNoteImage({
    bytes: new Uint8Array(source),
    mimeType: 'image/png',
    alt: 'Preview',
  });
  assert.equal(uploaded.status, 'uploaded');
  assert.match(
    s3.calls.at(-1).url,
    /\/example-bucket\/service-manager\/v4\/images\/[A-Za-z0-9_-]{32}\.json$/,
  );
  assert.equal(s3.calls.at(-1).headers.get('if-none-match'), '*');
  assert.doesNotMatch(JSON.stringify(uploaded), /AKIDEXAMPLE|EXAMPLEKEY|s3\.example/);

  const loaded = await work.runtime.loadNoteImage(uploaded.reference);
  assert.equal(loaded.status, 'loaded');
  assert.equal(loaded.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(loaded.bytes), source);

  const objectUrl = s3.calls.at(-1).url;
  s3.objects.delete(objectUrl);
  assert.deepEqual(await work.runtime.loadNoteImage(uploaded.reference), { status: 'missing' });
  assert.deepEqual(
    await work.runtime.loadNoteImage({ ...uploaded.reference, objectId: 'invalid' }),
    { status: 'error' },
  );
});

test('S3 runtime deduplicates equal attachment loads and caps active attachment transfers', async (t) => {
  const s3 = new MemoryS3();
  let randomValue = 0;
  let releaseAttachmentReads;
  const attachmentReadGate = new Promise((resolve) => { releaseAttachmentReads = resolve; });
  let holdAttachmentReads = false;
  let attachmentGets = 0;
  const work = await createRuntime(t, {
    clientId: 'notes-attachment-client',
    data: sharedData(),
    createRandomBytes: (size) => Buffer.alloc(size, (randomValue += 1) & 0xff),
    fetchImpl: async (url, options = {}) => {
      if ((options.method ?? 'GET') === 'GET' && String(url).includes('/v4/attachments/')) {
        attachmentGets += 1;
        if (holdAttachmentReads) await attachmentReadGate;
      }
      return s3.fetch(url, options);
    },
  });
  const references = [];
  for (const [index, contents] of ['one', 'two', 'three'].entries()) {
    const uploaded = await work.runtime.uploadNoteAttachment({
      bytes: new Uint8Array(Buffer.from(contents)),
      fileName: `attachment-${index + 1}.txt`,
      mimeType: 'text/plain',
    });
    assert.equal(uploaded.status, 'uploaded');
    references.push(uploaded.reference);
  }

  holdAttachmentReads = true;
  const first = work.runtime.loadNoteAttachment(references[0]);
  const duplicate = work.runtime.loadNoteAttachment(references[0]);
  const second = work.runtime.loadNoteAttachment(references[1]);
  await waitFor(() => attachmentGets === 2, 'two attachment reads should occupy the bounded transfer slots');
  assert.deepEqual(await work.runtime.loadNoteAttachment(references[2]), { status: 'error' });
  assert.equal(attachmentGets, 2);

  releaseAttachmentReads();
  const [firstResult, duplicateResult, secondResult] = await Promise.all([first, duplicate, second]);
  assert.equal(firstResult.status, 'loaded');
  assert.equal(duplicateResult.status, 'loaded');
  assert.equal(secondResult.status, 'loaded');
  assert.equal(Buffer.from(firstResult.bytes).toString('utf8'), 'one');
  assert.equal(Buffer.from(duplicateResult.bytes).toString('utf8'), 'one');
  assert.equal(Buffer.from(secondResult.bytes).toString('utf8'), 'two');
  assert.equal(attachmentGets, 2);

  holdAttachmentReads = false;
  const third = await work.runtime.loadNoteAttachment(references[2]);
  assert.equal(third.status, 'loaded');
  assert.equal(Buffer.from(third.bytes).toString('utf8'), 'three');
  assert.equal(attachmentGets, 3);
});

test('S3 runtime reports Notes image storage as unavailable until Endpoint, Bucket, AK, and SK are saved', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  let fetchCalls = 0;
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.20',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('', { status: 500 });
    },
  });
  t.after(() => runtime.shutdown());
  assert.deepEqual(
    await runtime.uploadNoteImage({ bytes: new Uint8Array(png()), mimeType: 'image/png' }),
    { status: 'not-configured' },
  );
  assert.deepEqual(await runtime.listNoteShares('unconfigured-note'), []);
  assert.equal(fetchCalls, 0);
});

test('S3 runtime creates Note shares without using the settings sync objects', async (t) => {
  const s3 = new MemoryS3();
  const work = await createRuntime(t, {
    clientId: 'notes-share-client',
    data: sharedData(),
    fetchImpl: s3.fetch,
  });
  const shared = await work.runtime.createNoteShare(note('share-note', '# Shared safely'), 24);
  assert.equal(shared.title, 'Note share-note');
  assert.equal(shared.status, 'active');
  assert.match(shared.url, /\/service-manager\/v4\/shares\//);
  assert.equal(s3.calls.filter((call) => call.method === 'PUT').length, 2);
  assert.ok(s3.calls.every((call) => !call.url.includes('/service-manager/v4/manifests/')));
  assert.ok(s3.calls.every((call) => call.url !== s3.headUrl));
});

test('S3 settings validation accepts a root endpoint and a separate bucket', () => {
  assert.deepEqual(validateS3SyncSettingsDraft(settingsDraft()), settingsDraft());
  assert.equal(
    validateS3SyncSettingsDraft(settingsDraft({ endpoint: `${ENDPOINT}/` })).endpoint,
    ENDPOINT,
  );
  assert.deepEqual(
    validateS3SyncSettingsDraft(settingsDraft({ syncEncryptionKey: SECRET_KEY })),
    settingsDraft({ syncEncryptionKey: SECRET_KEY }),
  );
  assert.throws(
    () => validateS3SyncSettingsDraft(settingsDraft({ syncEncryptionKey: '12345678' })),
    /at least 9 characters/,
  );
  assert.deepEqual(
    validateS3SyncSettingsDraft(settingsDraft({
      endpoint: 'http://localhost:9000',
      bucket: 'service-manager.backup',
    })),
    settingsDraft({ endpoint: 'http://localhost:9000', bucket: 'service-manager.backup' }),
  );

  assert.throws(
    () => validateS3SyncSettingsDraft(settingsDraft({ endpoint: 'http://s3.example.test' })),
    /must use HTTPS unless it targets localhost/,
  );
  assert.throws(
    () => validateS3SyncSettingsDraft(settingsDraft({ endpoint: `${ENDPOINT}/${BUCKET}` })),
    /cannot contain a bucket path/,
  );
  assert.throws(
    () => validateS3SyncSettingsDraft(settingsDraft({ endpoint: 'https://user:pass@s3.example.test' })),
    /cannot contain credentials/,
  );
  assert.throws(
    () => validateS3SyncSettingsDraft(settingsDraft({ bucket: 'UPPERCASE' })),
    /DNS-compatible/,
  );
  assert.throws(
    () => validateS3SyncSettingsDraft(settingsDraft({ bucket: 'ab' })),
    /DNS-compatible/,
  );
  assert.throws(
    () => validateS3SyncSettingsDraft({ ...settingsDraft(), secretAccessKey: undefined }),
    /Both the S3 access key ID and secret access key/,
  );
  assert.deepEqual(
    validateS3SyncSettingsDraft({ ...settingsDraft(), syncVersion: 99 }),
    settingsDraft(),
    'the object layout version is internal and cannot be selected by the renderer',
  );
});

test('S3 shared data size is rejected before full serialization', () => {
  assert.equal(measureBoundedJsonBytes({ items: [{ content: 'hello' }] }, 64), 31);
  for (const value of ['quote"slash\\', '\u0000\b\t\n\f\r', '中文🙂', '\ud800']) {
    assert.equal(measureBoundedJsonBytes({ value }, 1_024), Buffer.byteLength(JSON.stringify({ value }), 'utf8'));
  }
  for (const value of [new Array(3), Object.assign(new Array(3), { 1: 'x' })]) {
    assert.equal(measureBoundedJsonBytes(value, 1_024), Buffer.byteLength(JSON.stringify(value), 'utf8'));
  }
  assert.throws(
    () => measureBoundedJsonBytes({ items: [{ content: 'x'.repeat(128) }] }, 64),
    /snapshot is too large to sync/,
  );
  const circular = {};
  circular.self = circular;
  assert.throws(() => measureBoundedJsonBytes(circular, 1_024), /could not be serialized/);
});

test('S3SyncRuntime stores Endpoint and Bucket separately with protected credentials', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    createClientId: () => 'client-1',
  });

  const saved = await runtime.saveSettings(settingsDraft());
  assert.equal(saved.endpoint, ENDPOINT);
  assert.equal(saved.bucket, BUCKET);
  assert.equal(saved.region, 'us-east-1');
  assert.equal(saved.hasCredentials, true);
  assert.equal(saved.hasSyncEncryptionKey, true);
  assert.equal(saved.syncState.status, 'pending');
  assert.doesNotMatch(JSON.stringify(saved), /AKIDEXAMPLE|wJalr|encrypted/i);
  const revealed = await runtime.revealS3SyncCredentials();
  assert.equal(revealed.accessKeyId, ACCESS_KEY);
  assert.equal(revealed.secretAccessKey, SECRET_KEY);
  assert.match(revealed.syncEncryptionKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(saved.syncEncryptionKey, undefined);

  const settingsPath = path.join(userDataPath, 's3-sync.json');
  const persistedText = await readFile(settingsPath, 'utf8');
  const persisted = JSON.parse(persistedText);
  assert.equal(persisted.schemaVersion, 6);
  assert.equal(persisted.endpoint, ENDPOINT);
  assert.equal(persisted.bucket, BUCKET);
  assert.equal(persisted.clientId, 'client-1');
  assert.equal(typeof persisted.encryptedSyncEncryptionKey, 'string');
  assert.equal(typeof persisted.pendingSince, 'string');
  assert.equal('bucketUrl' in persisted, false);
  assert.equal('syncVersion' in persisted, false);
  assert.doesNotMatch(persistedText, /AKIDEXAMPLE|wJalr/);
  assert.doesNotMatch(persistedText, new RegExp(revealed.syncEncryptionKey));
  if (process.platform !== 'win32') assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);
  await runtime.shutdown();
});

test('S3SyncRuntime lets Settings replace a corrupt local settings file', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  const settingsPath = path.join(userDataPath, 's3-sync.json');
  await writeFile(settingsPath, '{not-json');
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    createClientId: () => 'recovered-client',
  });

  const brokenView = await runtime.getSettings();
  assert.equal(brokenView.endpoint, '');
  assert.equal(brokenView.hasCredentials, false);
  assert.equal(brokenView.syncState.status, 'error');
  assert.match(brokenView.syncState.message, /could not be loaded/);

  const saved = await runtime.saveSettings(settingsDraft());
  assert.equal(saved.hasCredentials, true);
  assert.equal(saved.syncState.status, 'pending');
  await runtime.shutdown();

  const persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(persisted.schemaVersion, 6);
  assert.equal(persisted.clientId, 'recovered-client');
  assert.equal(persisted.endpoint, ENDPOINT);
  assert.equal(persisted.bucket, BUCKET);
});

test('S3SyncRuntime preserves its merge base across AK, Region, and temporary credential clearing', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  const settingsPath = path.join(userDataPath, 's3-sync.json');
  await writeConfiguredSettings(userDataPath, 'stable-client', {
    lastRevision: 'stable-v4-base',
    lastSyncedAt: T0,
  });
  const createTestRuntime = () => new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    createClientId: () => 'must-not-replace-stable-client',
  });

  let runtime = createTestRuntime();
  await runtime.saveSettings(settingsDraft({
    region: 'eu-west-1',
    accessKeyId: 'ROTATEDAK',
  }));
  await runtime.shutdown();
  let persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(persisted.lastRevision, 'stable-v4-base');
  assert.equal(persisted.lastSyncedAt, T0);
  assert.equal(typeof persisted.encryptedSyncEncryptionKey, 'string');

  runtime = createTestRuntime();
  await runtime.saveSettings({
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: 'eu-west-1',
    clearCredentials: true,
  });
  await runtime.shutdown();
  persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(persisted.lastRevision, 'stable-v4-base');
  assert.equal('encryptedAccessKeyId' in persisted, false);
  assert.equal('encryptedSecretAccessKey' in persisted, false);
  assert.equal(typeof persisted.encryptedSyncEncryptionKey, 'string');
  assert.deepEqual(await runtime.revealS3SyncCredentials(), { syncEncryptionKey: SYNC_KEY });
  assert.doesNotMatch(JSON.stringify(persisted), new RegExp(SECRET_KEY.replace(/[+]/g, '\\+')));

  runtime = createTestRuntime();
  await runtime.saveSettings(settingsDraft({ region: 'eu-west-1', accessKeyId: 'RESTOREDAK' }));
  await runtime.shutdown();
  persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(persisted.lastRevision, 'stable-v4-base');

  runtime = createTestRuntime();
  await runtime.saveSettings(settingsDraft({
    region: 'eu-west-1',
    accessKeyId: 'DIFFERENTAK',
    secretAccessKey: 'different-encryption-secret',
  }));
  await runtime.shutdown();
  persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(persisted.lastRevision, 'stable-v4-base');
  assert.equal(persisted.lastSyncedAt, T0);
});

test('changing Endpoint or Bucket creates a fresh key unless an explicit shared key is supplied', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  await writeConfiguredSettings(userDataPath, 'target-client', {
    lastRevision: 'stale-target-revision',
    lastSyncedAt: T0,
  });
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    createRandomBytes: (size) => Buffer.alloc(size, 0x33),
  });

  await runtime.saveSettings(settingsDraft({
    endpoint: 'https://other-s3.example.test',
    syncEncryptionKey: SYNC_KEY,
  }));
  let revealed = await runtime.revealS3SyncCredentials();
  assert.equal(revealed.syncEncryptionKey, Buffer.alloc(32, 0x33).toString('base64url'));
  let persisted = JSON.parse(await readFile(path.join(userDataPath, 's3-sync.json'), 'utf8'));
  assert.equal('lastRevision' in persisted, false);
  assert.equal('lastSyncedAt' in persisted, false);

  const supplied = Buffer.alloc(32, 0x44).toString('base64url');
  await runtime.saveSettings(settingsDraft({
    endpoint: 'https://third-s3.example.test',
    syncEncryptionKey: supplied,
  }));
  revealed = await runtime.revealS3SyncCredentials();
  assert.equal(revealed.syncEncryptionKey, supplied);
  persisted = JSON.parse(await readFile(path.join(userDataPath, 's3-sync.json'), 'utf8'));
  assert.equal('encryptedPreviousSyncEncryptionKey' in persisted, false);
  await runtime.shutdown();
});

test('S3SyncRuntime persists pending local intent across shutdown and clears it after success', async (t) => {
  const s3 = new MemoryS3();
  const work = await createRuntime(t, {
    clientId: 'pending-client',
    data: sharedData([host('host-1', 'Initial Host')]),
    fetchImpl: s3.fetch,
  });
  await work.runtime.syncAllDataToS3();
  const settingsPath = path.join(work.userDataPath, 's3-sync.json');
  let persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal('pendingSince' in persisted, false);

  work.state.data = sharedData([host('host-1', 'Offline Host')]);
  work.runtime.markLocalChange();
  await work.runtime.shutdown();
  persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(typeof persisted.pendingSince, 'string');

  const reopened = new S3SyncRuntime({
    userDataPath: work.userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => clone(work.state.data),
    snapshotApplier: async (data) => { work.state.data = clone(data); },
    fetchImpl: s3.fetch,
    now: () => new Date(T1),
    createRevision: createRevisionFactory('pending-reopened'),
    createClientId: () => 'must-not-replace-pending-client',
    createRandomBytes: (size) => Buffer.alloc(size, size),
  });
  const reopenedView = await reopened.getSettings();
  assert.equal(reopenedView.syncState.status, 'pending');
  assert.equal(reopenedView.syncState.pending, true);
  await reopened.syncAllDataToS3();
  await reopened.shutdown();
  persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal('pendingSince' in persisted, false);
});

test('S3SyncRuntime persists a new local pending intent while an S3 request is still active', async (t) => {
  const s3 = new MemoryS3();
  let releaseRequest;
  let markRequestStarted;
  const requestGate = new Promise((resolve) => { releaseRequest = resolve; });
  const requestStarted = new Promise((resolve) => { markRequestStarted = resolve; });
  let requestBlocked = false;
  const fetchImpl = async (url, options) => {
    if (
      !requestBlocked
      && (options.method ?? 'GET') === 'PUT'
      && String(url) === s3.headUrl
    ) {
      requestBlocked = true;
      markRequestStarted();
      await requestGate;
    }
    return s3.fetch(url, options);
  };
  const work = await createRuntime(t, {
    clientId: 'pending-during-request',
    data: sharedData([host('host-1', 'Initial Host')]),
    fetchImpl,
  });

  const syncing = work.runtime.syncAllDataToS3();
  await requestStarted;
  try {
    const progressBeforeEdit = work.runtime.getSyncState();
    assert.equal(progressBeforeEdit.status, 'syncing');
    assert.equal(progressBeforeEdit.phase, 'uploading');
    assert.deepEqual(
      [progressBeforeEdit.completedItems, progressBeforeEdit.totalItems],
      [1, 2],
    );
    work.state.data = sharedData([host('host-1', 'Edited While Syncing')]);
    work.runtime.markLocalChange();

    const settingsPath = path.join(work.userDataPath, 's3-sync.json');
    const deadline = Date.now() + 2_000;
    let persisted;
    while (!persisted?.pendingSince && Date.now() < deadline) {
      persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
      if (!persisted.pendingSince) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(typeof persisted?.pendingSince, 'string');
    const progressAfterEdit = work.runtime.getSyncState();
    assert.equal(progressAfterEdit.pending, true);
    assert.equal(progressAfterEdit.status, 'syncing');
    assert.equal(progressAfterEdit.phase, progressBeforeEdit.phase);
    assert.equal(progressAfterEdit.completedItems, progressBeforeEdit.completedItems);
    assert.equal(progressAfterEdit.totalItems, progressBeforeEdit.totalItems);
  } finally {
    releaseRequest();
    await syncing;
  }
});

test('S3SyncRuntime migrates schema 1 through 4 settings without retaining a stale cloud merge base', async (t) => {
  const protector = fakeProtector();
  const encryptedAccessKeyId = protector.encryptString(ACCESS_KEY).toString('base64');
  const encryptedSecretAccessKey = protector.encryptString(SECRET_KEY).toString('base64');
  const cases = [
    {
      name: 'schema 1',
      value: {
        schemaVersion: 1,
        endpoint: `${BUCKET_URL}/service-manager/snapshot.json`,
        region: 'us-east-1',
        syncVersion: 1,
        encryptedAccessKeyId,
        encryptedSecretAccessKey,
        lastSyncedAt: T0,
        lastRevision: 'stale-revision',
      },
      expectedClientId: 'migrated-client',
      createClientId: () => 'migrated-client',
    },
    {
      name: 'schema 2',
      value: {
        schemaVersion: 2,
        bucketUrl: BUCKET_URL,
        region: 'us-east-1',
        clientId: 'stable-schema-2-client',
        encryptedAccessKeyId,
        encryptedSecretAccessKey,
        lastSyncedAt: T0,
        lastRevision: 'stale-revision',
      },
      expectedClientId: 'stable-schema-2-client',
      createClientId: () => {
        throw new Error('schema 2 must preserve its stable client identity');
      },
    },
    {
      name: 'schema 3',
      value: {
        schemaVersion: 3,
        endpoint: ENDPOINT,
        bucket: BUCKET,
        region: 'us-east-1',
        clientId: 'stable-schema-3-client',
        encryptedAccessKeyId,
        encryptedSecretAccessKey,
        lastSyncedAt: T0,
        lastRevision: 'stale-head-revision',
      },
      expectedClientId: 'stable-schema-3-client',
      createClientId: () => {
        throw new Error('schema 3 must preserve its stable client identity');
      },
    },
    {
      name: 'schema 4',
      value: {
        schemaVersion: 4,
        endpoint: ENDPOINT,
        bucket: BUCKET,
        region: 'us-east-1',
        clientId: 'stable-schema-4-client',
        encryptedAccessKeyId,
        encryptedSecretAccessKey,
        encryptedSecretKeyFingerprint: protector.encryptString('0'.repeat(64)).toString('base64'),
        lastSyncedAt: T0,
        lastRevision: 'stale-sk-encrypted-revision',
      },
      expectedClientId: 'stable-schema-4-client',
      createClientId: () => {
        throw new Error('schema 4 must preserve its stable client identity');
      },
    },
  ];

  for (const migration of cases) {
    await t.test(migration.name, async () => {
      const userDataPath = await temporaryDirectory(t);
      const settingsPath = path.join(userDataPath, 's3-sync.json');
      await writeFile(settingsPath, JSON.stringify(migration.value));
      const runtime = new S3SyncRuntime({
        userDataPath,
        appVersion: '0.3.19',
        credentialProtector: protector,
        snapshotProvider: async () => sharedData(),
        createClientId: migration.createClientId,
        createRandomBytes: (size) => Buffer.alloc(size, 0x37),
      });

      const view = await runtime.getSettings();
      assert.equal(view.endpoint, ENDPOINT);
      assert.equal(view.bucket, BUCKET);
      assert.equal(view.hasCredentials, true);
      assert.equal(view.hasSyncEncryptionKey, true);
      assert.equal(view.lastRevision, undefined, 'stale cloud-layout state is not a v4 manifest base');
      const migrated = JSON.parse(await readFile(settingsPath, 'utf8'));
      assert.equal(migrated.schemaVersion, 6);
      assert.equal(migrated.endpoint, ENDPOINT);
      assert.equal(migrated.bucket, BUCKET);
      assert.equal(migrated.clientId, migration.expectedClientId);
      assert.equal('bucketUrl' in migrated, false);
      assert.equal('syncVersion' in migrated, false);
      assert.equal('lastRevision' in migrated, false);
      const revealed = await runtime.revealS3SyncCredentials();
      assert.equal(revealed.accessKeyId, ACCESS_KEY);
      assert.equal(revealed.secretAccessKey, SECRET_KEY);
      assert.equal(revealed.syncEncryptionKey, Buffer.alloc(32, 0x37).toString('base64url'));
      assert.equal('encryptedSecretKeyFingerprint' in migrated, false);
      await runtime.shutdown();
    });
  }
});

test('schema 5 migration keeps credentials and the independent Sync Key but clears every v4 merge marker', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  const protector = fakeProtector();
  const settingsPath = path.join(userDataPath, 's3-sync.json');
  await writeFile(settingsPath, JSON.stringify({
    schemaVersion: 5,
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: 'us-east-1',
    clientId: 'v4-client',
    encryptedAccessKeyId: protector.encryptString(ACCESS_KEY).toString('base64'),
    encryptedSecretAccessKey: protector.encryptString(SECRET_KEY).toString('base64'),
    encryptedSyncEncryptionKey: protector.encryptString(SYNC_KEY).toString('base64'),
    encryptedPreviousSyncEncryptionKey: 'stale-key-state-is-not-validated',
    lastSyncedAt: T0,
    lastRevision: 'v4-merge-base',
    pendingSince: T1,
  }));
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: protector,
    snapshotProvider: async () => sharedData(),
    createClientId: () => { throw new Error('the stable client ID must be retained'); },
  });

  const view = await runtime.getSettings();
  assert.equal(view.hasCredentials, true);
  assert.equal(view.hasSyncEncryptionKey, true);
  assert.equal(view.lastSyncedAt, undefined);
  assert.equal(view.lastRevision, undefined);
  const revealed = await runtime.revealS3SyncCredentials();
  assert.equal(revealed.syncEncryptionKey, SYNC_KEY);
  const migrated = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(migrated.schemaVersion, 6);
  assert.equal(migrated.clientId, 'v4-client');
  assert.equal('encryptedPreviousSyncEncryptionKey' in migrated, false);
  assert.equal('lastSyncedAt' in migrated, false);
  assert.equal('lastRevision' in migrated, false);
  assert.equal('pendingSince' in migrated, false);
  await runtime.shutdown();
});

test('S3SyncRuntime refuses Electron basic_text credential storage', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  const protector = {
    ...fakeProtector(),
    getSelectedStorageBackend: () => 'basic_text',
  };
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: protector,
    snapshotProvider: async () => sharedData(),
  });

  await assert.rejects(runtime.saveSettings(settingsDraft()), /Secure credential storage is unavailable/);
  const settings = await runtime.getSettings();
  assert.equal(settings.endpoint, '');
  assert.equal(settings.bucket, '');
  assert.equal(settings.hasCredentials, false);
  assert.equal(settings.hasSyncEncryptionKey, false);
  assert.equal(settings.syncState.status, 'not-configured');
  await assert.rejects(runtime.revealS3SyncCredentials(), /unavailable/);
  await runtime.shutdown();
});

test('S3 reconciliation publishes concise bounded progress and clears it at completion', async (t) => {
  const s3 = new MemoryS3();
  const work = await createRuntime(t, {
    clientId: 'progress-push',
    data: sharedData([host('private-host-id', 'Private Host')]),
    fetchImpl: s3.fetch,
  });

  const result = await work.runtime.syncAllDataToS3();
  assert.equal(result.action, 'pushed');
  const syncingStates = work.syncStates.filter((state) => state.status === 'syncing');
  const phases = syncingStates.map((state) => state.phase);
  assert.equal(phases[0], 'checking');
  assert.ok(phases.includes('reading-local'));
  assert.ok(phases.includes('uploading'));
  assert.equal(phases.at(-1), 'finishing');

  const uploadStates = syncingStates.filter((state) => state.phase === 'uploading');
  assert.deepEqual(
    [uploadStates[0].completedItems, uploadStates[0].totalItems],
    [0, 2],
  );
  assert.deepEqual(
    [uploadStates.at(-1).completedItems, uploadStates.at(-1).totalItems],
    [2, 2],
  );
  for (const state of uploadStates) {
    assert.ok(Number.isSafeInteger(state.completedItems));
    assert.ok(Number.isSafeInteger(state.totalItems));
    assert.ok(state.completedItems >= 0 && state.completedItems <= state.totalItems);
  }
  assert.doesNotMatch(
    JSON.stringify(syncingStates),
    /s3\.example|example-bucket|private-host-id|Private Host|progress-push-revision/,
  );

  const finalState = work.runtime.getSyncState();
  assert.equal(finalState.status, 'synced');
  assert.equal('phase' in finalState, false);
  assert.equal('completedItems' in finalState, false);
  assert.equal('totalItems' in finalState, false);
});

test('v4 reconciliation publishes only a Hosts and Proxy manifest plus its conditional head', async (t) => {
  const s3 = new MemoryS3();
  const data = sharedData([host('host-1', 'Private Settings')]);
  const { runtime, userDataPath } = await createRuntime(t, {
    clientId: 'home',
    data,
    fetchImpl: s3.fetch,
  });

  const result = await runtime.syncAllDataToS3();
  assert.equal(result.action, 'pushed');
  assert.equal(result.revision, 'home-revision-1');
  assert.ok(result.byteLength > 0);
  assert.ok(s3.objects.has(buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, result.revision)));
  assert.ok(s3.objects.has(buildS3V4HeadObjectUrl(ENDPOINT, BUCKET)));
  assert.equal(s3.calls.filter((call) => call.method === 'PUT').length, 2);
  assert.equal(s3.calls.find((call) => call.url.endsWith('/manifests/home-revision-1.json')).headers.get('if-none-match'), '*');
  assert.equal(s3.calls.find((call) => call.url.endsWith('/head.json') && call.method === 'PUT').headers.get('if-none-match'), '*');
  assert.ok(s3.calls.every((call) => !/\/notes(?:-trees)?\/|notes\/database/.test(call.url)));

  const manifest = decryptS3ManifestV4(
    JSON.parse(s3.objects.get(buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, result.revision)).body),
    SYNC_KEY,
  );
  assert.deepEqual(manifest.data, {
    schemaVersion: 4,
    hosts: data.hosts,
    proxy: data.proxy,
  });
  assert.equal('notes' in manifest.data, false);
  assert.doesNotMatch([...s3.objects.values()].map((value) => value.body).join('\n'), /Private Settings|host-password/);

  const persisted = await readFile(path.join(userDataPath, 's3-sync.json'), 'utf8');
  assert.doesNotMatch(persisted, /AKIDEXAMPLE|wJalr|Private Settings/);
  const view = await runtime.getSettings();
  assert.equal(view.lastRevision, result.revision);
  assert.equal(view.syncState.status, 'synced');
  assert.equal(view.syncState.pending, false);
});

test('a second independent client automatically pulls the shared cloud settings head', async (t) => {
  const s3 = new MemoryS3();
  const cloudData = sharedData([host('cloud-host', 'Created At Home')]);
  const home = await createRuntime(t, {
    clientId: 'home',
    data: cloudData,
    fetchImpl: s3.fetch,
  });
  assert.equal((await home.runtime.syncAllDataToS3()).action, 'pushed');

  const work = await createRuntime(t, {
    clientId: 'work',
    data: sharedData(),
    fetchImpl: s3.fetch,
  });
  await work.runtime.startAutoSync();
  await waitFor(
    () => work.state.applied.length === 1 && work.runtime.getSyncState().status === 'synced',
    'the second client did not automatically finish pulling cloud data',
  );

  assert.deepEqual(work.state.data.hosts, cloudData.hosts);
  assert.deepEqual(work.state.data.proxy, cloudData.proxy);
  assert.equal(work.runtime.getSyncState().status, 'synced');
  assert.equal(work.runtime.getSyncState().lastRevision, 'home-revision-1');
});

test('startup S3 state blocks through the initial reconcile and settles after renderer-safe data apply', async (t) => {
  const s3 = new MemoryS3();
  const client = await createRuntime(t, {
    clientId: 'startup-state',
    data: sharedData([host('startup-host', 'Startup Host')]),
    fetchImpl: s3.fetch,
  });

  assert.equal(client.runtime.getStartupSyncState().status, 'checking');
  await client.runtime.startAutoSync();

  assert.equal(client.runtime.getStartupSyncState().status, 'ready');
  assert.equal(client.startupStates[0].status, 'syncing');
  assert.ok(client.startupStates.slice(0, -1).every((state) => state.status === 'syncing'));
  assert.ok(client.startupStates.some((state) => state.syncState.phase === 'checking'));
  assert.equal(client.startupStates.at(-1).syncState.status, 'synced');
  assert.equal(client.startupStates.at(-1).status, 'ready');

  const startupEventCount = client.startupStates.length;
  await client.runtime.syncAllDataToS3();
  assert.ok(client.startupStates.length > startupEventCount);
  assert.ok(client.startupStates.slice(startupEventCount).every((state) => state.status === 'ready'));
});

test('startup S3 state releases the application after an offline or failed reconcile', async (t) => {
  const client = await createRuntime(t, {
    clientId: 'startup-failure',
    data: sharedData(),
    fetchImpl: async () => new Response('', { status: 503 }),
  });

  await assert.rejects(client.runtime.startAutoSync(), /S3 sync failed/);
  assert.equal(client.runtime.getStartupSyncState().status, 'ready');
  assert.equal(client.runtime.getStartupSyncState().syncState.status, 'offline');
  assert.equal(client.startupStates.at(-1).status, 'ready');
});

test('startup S3 state immediately releases an application without configured sync', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  const startupStates = [];
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.50',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    createClientId: () => 'startup-not-configured',
    onStartupStateChanged: (state) => startupStates.push(clone(state)),
  });
  t.after(() => runtime.shutdown());

  await runtime.startAutoSync();

  assert.equal(runtime.getStartupSyncState().status, 'ready');
  assert.equal(runtime.getStartupSyncState().syncState.status, 'not-configured');
  assert.deepEqual(startupStates.map((state) => state.status), ['ready']);
});

test('two clients keep syncing settings after one rotates only its S3 AK and SK', async (t) => {
  const s3 = new MemoryS3();
  const home = await createRuntime(t, {
    clientId: 'home-key-rotation',
    data: sharedData([host('shared-host', 'Before Rotation')]),
    fetchImpl: s3.fetch,
  });
  const work = await createRuntime(t, {
    clientId: 'work-key-rotation',
    data: sharedData(),
    fetchImpl: s3.fetch,
  });
  await home.runtime.syncAllDataToS3();
  await work.runtime.syncAllDataToS3();
  const baseRevision = work.runtime.getSyncState().lastRevision;

  await work.runtime.saveSettings(settingsDraft({
    accessKeyId: 'ROTATEDACCESSKEY',
    secretAccessKey: 'rotated-s3-signing-secret',
  }));
  assert.equal((await work.runtime.getSettings()).lastRevision, baseRevision);
  assert.equal((await work.runtime.revealS3SyncCredentials()).syncEncryptionKey, SYNC_KEY);

  home.state.data = sharedData([host('shared-host', 'After Rotation')]);
  await home.runtime.syncAllDataToS3();
  assert.equal((await work.runtime.syncAllDataToS3()).action, 'pulled');
  assert.equal(work.state.data.hosts.items[0].name, 'After Rotation');
  await Promise.all([home.runtime.shutdown(), work.runtime.shutdown()]);
});

test('a client with a different Sync Encryption Key fails closed without replacing cloud data', async (t) => {
  const s3 = new MemoryS3();
  const home = await createRuntime(t, {
    clientId: 'correct-key-client',
    data: sharedData([host('cloud-host', 'Must Survive')]),
    fetchImpl: s3.fetch,
  });
  await home.runtime.syncAllDataToS3();
  const originalHead = s3.head.body;
  const protector = fakeProtector();
  const wrongKey = Buffer.alloc(32, 0x7f).toString('base64url');
  const work = await createRuntime(t, {
    clientId: 'wrong-key-client',
    data: sharedData([host('local-host', 'Must Not Overwrite')]),
    fetchImpl: s3.fetch,
    persistedSettings: {
      encryptedSyncEncryptionKey: protector.encryptString(wrongKey).toString('base64'),
    },
  });

  await assert.rejects(work.runtime.syncAllDataToS3(), /Sync Encryption Key does not match/);
  assert.equal(s3.head.body, originalHead);
  assert.equal(work.state.applied.length, 0);
  assert.equal(work.runtime.getSyncState().status, 'error');
  await Promise.all([home.runtime.shutdown(), work.runtime.shutdown()]);
});

test('an explicit Sync Key repairs unreadable current and previous safeStorage values without losing the merge base', async (t) => {
  const s3 = new MemoryS3();
  const data = sharedData([host('repair-key-host', 'Cloud Remains Canonical')]);
  const home = await createRuntime(t, {
    clientId: 'repair-key-home',
    data,
    fetchImpl: s3.fetch,
  });
  const pushed = await home.runtime.syncAllDataToS3();
  const originalHead = s3.head.body;
  const unreadableCiphertext = Buffer.from('not-a-fake-protector-value', 'utf8').toString('base64');

  const repaired = await createRuntime(t, {
    clientId: 'repair-key-client',
    data,
    fetchImpl: s3.fetch,
    persistedSettings: {
      encryptedSyncEncryptionKey: unreadableCiphertext,
      encryptedPreviousSyncEncryptionKey: unreadableCiphertext,
      lastRevision: pushed.revision,
      lastSyncedAt: T0,
    },
  });
  const saved = await repaired.runtime.saveSettings(settingsDraft({ syncEncryptionKey: SYNC_KEY }));
  assert.equal(saved.lastRevision, pushed.revision);
  let persisted = JSON.parse(await readFile(path.join(repaired.userDataPath, 's3-sync.json'), 'utf8'));
  assert.equal('encryptedPreviousSyncEncryptionKey' in persisted, false);
  assert.equal(
    fakeProtector().decryptString(Buffer.from(persisted.encryptedSyncEncryptionKey, 'base64')),
    SYNC_KEY,
  );
  assert.equal((await repaired.runtime.syncAllDataToS3()).action, 'up-to-date');
  assert.equal(s3.head.body, originalHead);

  const wrongKey = Buffer.alloc(32, 0x6d).toString('base64url');
  const wrong = await createRuntime(t, {
    clientId: 'repair-key-wrong-client',
    data,
    fetchImpl: s3.fetch,
    persistedSettings: {
      encryptedSyncEncryptionKey: unreadableCiphertext,
      encryptedPreviousSyncEncryptionKey: unreadableCiphertext,
      lastRevision: pushed.revision,
      lastSyncedAt: T0,
    },
  });
  const wrongSaved = await wrong.runtime.saveSettings(settingsDraft({ syncEncryptionKey: wrongKey }));
  assert.equal(wrongSaved.lastRevision, pushed.revision);
  persisted = JSON.parse(await readFile(path.join(wrong.userDataPath, 's3-sync.json'), 'utf8'));
  assert.equal('encryptedPreviousSyncEncryptionKey' in persisted, false);
  await assert.rejects(wrong.runtime.syncAllDataToS3(), /Sync Encryption Key does not match/);
  assert.equal(s3.head.body, originalHead);

  await Promise.all([home.runtime.shutdown(), repaired.runtime.shutdown(), wrong.runtime.shutdown()]);
});

test('an intentional Sync Encryption Key change rewrites only the settings manifest and retires the previous key', async (t) => {
  const s3 = new MemoryS3();
  const client = await createRuntime(t, {
    clientId: 'encryption-key-rotation',
    data: sharedData([host('rotation-host', 'Rotate Settings')]),
    fetchImpl: s3.fetch,
  });
  await client.runtime.syncAllDataToS3();
  const rotatedKey = Buffer.alloc(32, 0x61).toString('base64url');
  await client.runtime.saveSettings(settingsDraft({ syncEncryptionKey: rotatedKey }));
  let persisted = JSON.parse(await readFile(path.join(client.userDataPath, 's3-sync.json'), 'utf8'));
  assert.equal(typeof persisted.encryptedPreviousSyncEncryptionKey, 'string');

  s3.calls.length = 0;
  const result = await client.runtime.syncAllDataToS3();
  assert.equal(result.action, 'pushed');
  const head = JSON.parse(s3.head.body);
  assert.equal(head.encryptionKeyId, getS3SyncEncryptionKeyId(rotatedKey));
  const manifestEnvelope = JSON.parse(
    s3.objects.get(buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, result.revision)).body,
  );
  assert.equal(manifestEnvelope.encryption.keyId, getS3SyncEncryptionKeyId(rotatedKey));
  const manifest = decryptS3ManifestV4(manifestEnvelope, rotatedKey);
  assert.deepEqual(manifest.data.hosts, client.state.data.hosts);
  assert.deepEqual(manifest.data.proxy, client.state.data.proxy);
  assert.equal('notes' in manifest.data, false);
  assert.ok(s3.calls.every((call) => !/\/notes(?:-trees)?\/|notes\/database/.test(call.url)));
  persisted = JSON.parse(await readFile(path.join(client.userDataPath, 's3-sync.json'), 'utf8'));
  assert.equal('encryptedPreviousSyncEncryptionKey' in persisted, false);
  assert.equal((await client.runtime.revealS3SyncCredentials()).syncEncryptionKey, rotatedKey);
  await client.runtime.shutdown();
});

test('a late settings edit fences cloud apply and is reconciled before advancing the local base', async (t) => {
  const s3 = new MemoryS3();
  const base = sharedData([host('shared-host', 'Base Host')]);
  const home = await createRuntime(t, { clientId: 'home', data: base, fetchImpl: s3.fetch });
  let applyAttempts = 0;
  let rejectNextApply = false;
  const work = await createRuntime(t, {
    clientId: 'work',
    data: sharedData(),
    fetchImpl: s3.fetch,
    snapshotApplier: async ({ data, expectedLocal, state }) => {
      applyAttempts += 1;
      if (rejectNextApply) {
        rejectNextApply = false;
        assert.deepEqual(expectedLocal, base);
        state.data = sharedData([host('shared-host', 'Base Host')], { mode: 'global' });
        return false;
      }
      state.data = clone(data);
      state.applied.push(clone(data));
      return true;
    },
  });
  await home.runtime.syncAllDataToS3();
  await work.runtime.syncAllDataToS3();

  home.state.data = sharedData([host('shared-host', 'Cloud Host')]);
  await home.runtime.syncAllDataToS3();
  rejectNextApply = true;

  const result = await work.runtime.syncAllDataToS3();
  assert.equal(result.action, 'pushed');
  assert.equal(applyAttempts, 3);
  assert.equal(work.state.data.hosts.items[0].name, 'Cloud Host');
  assert.equal(work.state.data.proxy.settings.mode, 'global');
  assert.equal(work.runtime.getSyncState().lastRevision, result.revision);
});

test('a true Hosts conflict keeps cloud canonical and saves an encrypted local recovery', async (t) => {
  const s3 = new MemoryS3();
  const base = sharedData([host('shared-host', 'Base Host')]);
  const home = await createRuntime(t, { clientId: 'home', data: base, fetchImpl: s3.fetch });
  const work = await createRuntime(t, { clientId: 'work', data: sharedData(), fetchImpl: s3.fetch });
  await home.runtime.syncAllDataToS3();
  await work.runtime.syncAllDataToS3();

  home.state.data = sharedData([host('shared-host', 'Cloud Host')]);
  await home.runtime.syncAllDataToS3();
  work.state.data = sharedData([host('shared-host', 'Local Host')]);
  const result = await work.runtime.syncAllDataToS3();

  assert.equal(result.action, 'conflict');
  assert.equal(work.state.data.hosts.items[0].name, 'Cloud Host');
  const recoveryDirectory = path.join(work.userDataPath, 's3-sync-recovery');
  const recoveryFiles = await readdir(recoveryDirectory);
  assert.equal(recoveryFiles.length, 1);
  const envelope = JSON.parse(await readFile(path.join(recoveryDirectory, recoveryFiles[0]), 'utf8'));
  const recovery = decryptS3LocalRecovery(envelope, SYNC_KEY);
  assert.equal(recovery.objectType, 'local-conflict-recovery');
  assert.equal(recovery.data.hosts.items[0].name, 'Local Host');
  assert.doesNotMatch(JSON.stringify(envelope), /Local Host|host-password/);
});

test('encrypted local recovery serialization accepts large settings ciphertext', () => {
  const largeSubscription = 'x'.repeat(13 * 1024 * 1024);
  const recovery = createS3LocalRecoverySnapshot(sharedData([], { subscriptionYaml: largeSubscription }), {
    appVersion: '0.3.72',
    recoveryId: 'large-recovery',
    clientId: 'large-client',
    createdAt: T0,
  });
  const envelope = encryptS3LocalRecovery(recovery, SYNC_KEY, (size) => Buffer.alloc(size, size));
  assert.ok(envelope.ciphertext.length > 16 * 1024 * 1024, 'test must cover a multi-megabyte base64 ciphertext');

  const serialized = serializeEncryptedS3LocalRecovery(envelope);
  const decrypted = decryptS3LocalRecovery(JSON.parse(serialized), SYNC_KEY);
  assert.equal(decrypted.recoveryId, 'large-recovery');
  assert.equal(decrypted.data.proxy.subscriptionYaml.length, largeSubscription.length);
});

test('S3SyncRuntime keeps one in-flight reconcile for concurrent manual requests', async (t) => {
  const s3 = new MemoryS3();
  let release;
  let providerCount = 0;
  let firstRequest = true;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async (url, options) => {
    if (firstRequest) {
      firstRequest = false;
      await gate;
    }
    return s3.fetch(url, options);
  };
  const userDataPath = await temporaryDirectory(t);
  await writeConfiguredSettings(userDataPath, 'single-flight');
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => {
      providerCount += 1;
      return sharedData();
    },
    snapshotApplier: async () => undefined,
    fetchImpl,
    createRevision: () => 'single-flight-revision',
  });

  const first = runtime.syncAllDataToS3();
  const second = runtime.syncAllDataToS3();
  assert.strictEqual(first, second);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s3.calls.length, 0, 'the shared GET is still blocked');
  release();
  await Promise.all([first, second]);
  assert.equal(providerCount, 1);
  assert.equal(s3.calls.filter((call) => call.method === 'GET').length, 1);
  await runtime.shutdown();
});

test('S3SyncRuntime times out a stalled reconcile and shutdown aborts an active reconcile', async (t) => {
  const createStalledFetch = (onStart) => async (_url, options) => {
    onStart();
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener(
        'abort',
        () => reject(new Error(`request body with ${SECRET_KEY}`)),
        { once: true },
      );
    });
  };

  const timeout = await createRuntime(t, {
    clientId: 'timeout',
    data: sharedData(),
    fetchImpl: createStalledFetch(() => undefined),
    timeoutMs: 5,
  });
  await assert.rejects(timeout.runtime.syncAllDataToS3(), /^Error: S3 sync timed out\.$/);
  const timeoutState = timeout.runtime.getSyncState();
  assert.equal(timeoutState.status, 'offline');
  assert.equal('phase' in timeoutState, false);
  assert.equal('completedItems' in timeoutState, false);
  assert.equal('totalItems' in timeoutState, false);
  assert.doesNotMatch(timeoutState.message, /wJalr/);

  let started;
  const requestStarted = new Promise((resolve) => { started = resolve; });
  const shutdown = await createRuntime(t, {
    clientId: 'shutdown',
    data: sharedData(),
    fetchImpl: createStalledFetch(started),
  });
  const pending = shutdown.runtime.syncAllDataToS3();
  await requestStarted;
  await shutdown.runtime.shutdown();
  await assert.rejects(pending, /^Error: S3 sync was cancelled\.$/);
});

test('S3SyncRuntime does not schedule its startup sync after shutdown starts', async (t) => {
  const userDataPath = await temporaryDirectory(t);
  let releaseSettings;
  const settingsGate = new Promise((resolve) => { releaseSettings = resolve; });
  const runtime = new S3SyncRuntime({
    userDataPath,
    appVersion: '0.3.19',
    credentialProtector: fakeProtector(),
    snapshotProvider: async () => sharedData(),
    createClientId: () => 'shutdown-settings-client',
  });
  runtime.loadSettings = () => settingsGate;

  const starting = runtime.startAutoSync();
  await new Promise((resolve) => setImmediate(resolve));
  await runtime.shutdown();
  releaseSettings({
    schemaVersion: 6,
    endpoint: '',
    bucket: '',
    region: 'us-east-1',
    clientId: 'shutdown-settings-client',
  });
  await starting;

  assert.equal(runtime.debounceTimer, undefined);
});

test('automatic settings polling uses one minute interval and the ordinary reconcile', async () => {
  const runtimeSource = await readFile(path.join(__dirname, '..', 'src', 'main', 's3', 's3Sync.ts'), 'utf8');
  assert.equal((runtimeSource.match(/setInterval\(/g) ?? []).length, 1);
  assert.match(runtimeSource, /this\.pollTimer = setInterval\([\s\S]*?60_000\)/);
  assert.match(runtimeSource, /startAutoSync\(\)[\s\S]*?await this\.requestSync\(false\)/);
  assert.match(runtimeSource, /finally \{ this\.updateStartupStatus\('ready'\); \}/);
  assert.doesNotMatch(runtimeSource, /NotesDatabaseSync|notesDatabaseS3|NotesUploadSchedule|quitConfirmation/);
});

test('S3SyncRuntime returns bounded safe errors without leaking endpoint, data, or credentials', async (t) => {
  const secretContent = 'host-password-and-private-settings';
  const runtime = await createRuntime(t, {
    clientId: 'safe-error',
    data: sharedData([host('private-host', secretContent)]),
    fetchImpl: async () => new Response(
      `<Error><Code>AccessDenied</Code><Message>${SECRET_KEY} ${secretContent} ${ENDPOINT}</Message></Error>`,
      { status: 403 },
    ),
  });

  await assert.rejects(runtime.runtime.syncAllDataToS3(), (error) => {
    assert.equal(error.message, 'S3 sync failed (403 AccessDenied).');
    assert.doesNotMatch(error.message, /wJalr|host-password|private-host|s3\.example/);
    return true;
  });
  const state = runtime.runtime.getSyncState();
  assert.equal(state.status, 'error');
  assert.equal(state.message, 'S3 sync failed (403 AccessDenied).');
  assert.doesNotMatch(JSON.stringify(state), /wJalr|host-password|private-host|s3\.example/);
});

test('sync runtime reports request failures and the failing phase through its local diagnostics callback', async (t) => {
  const events = [];
  const client = await createRuntime(t, {
    clientId: 'diagnostics',
    data: sharedData(),
    onDiagnostic: (event) => events.push(event),
    fetchImpl: async () => new Response('<Error><Code>AccessDenied</Code><Message>private-body</Message></Error>', { status: 403 }),
  });
  await assert.rejects(client.runtime.syncAllDataToS3(), /403/);
  assert.ok(events.some((event) => event.kind === 'http-failure' && event.objectType === 'head' && event.code === 'AccessDenied'));
  assert.ok(events.some((event) => event.kind === 'sync-failure' && event.phase === 'checking'));
  assert.doesNotMatch(JSON.stringify(events), /private-body/);
});

test('settings polling pulls new services without any Notes database channel', async (t) => {
  let poll;
  t.mock.method(global, 'setInterval', (callback, delay) => {
    assert.equal(delay, 60_000);
    poll = callback;
    return { unref() {} };
  });
  const s3 = new MemoryS3();
  const source = await createRuntime(t, {
    clientId: 'host-source',
    data: sharedData([host('host-1', 'Host')]),
    fetchImpl: s3.fetch,
  });
  await source.runtime.syncAllDataToS3();
  const receiver = await createRuntime(t, {
    clientId: 'host-receiver',
    data: sharedData(),
    fetchImpl: s3.fetch,
  });
  await receiver.runtime.startAutoSync();
  for (const name of ['people-management', 'another-service']) {
    source.state.data.hosts.items[0].services.push({ id: name, name, startCommand: 'sleep 60', port: 8081 });
    await source.runtime.syncAllDataToS3();
    poll();
    await waitFor(
      () => receiver.state.data.hosts.items[0].services.some((service) => service.name === name),
      'service was not pulled by settings polling',
    );
    await receiver.runtime.operationQueue;
    assert.equal(receiver.runtime.getSyncState().status, 'synced');
  }
});

test('host edit debounce synchronizes settings and clears pending state', async (t) => {
  const s3 = new MemoryS3();
  const client = await createRuntime(t, {
    clientId: 'host-debounce',
    data: sharedData([host('host-1', 'Host')]),
    fetchImpl: s3.fetch,
  });
  await client.runtime.syncAllDataToS3();
  client.state.data.hosts.items[0].services.push({
    id: 'new-service',
    name: 'New service',
    startCommand: 'sleep 60',
    port: 8081,
  });
  let settingsTimer;
  const nativeTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 2_000) {
      settingsTimer = callback;
      return { unref() {} };
    }
    return nativeTimeout(callback, delay, ...args);
  });
  client.runtime.markLocalChange();
  await waitFor(() => settingsTimer, 'settings debounce was not scheduled');
  settingsTimer();
  await waitFor(() => client.runtime.getSyncState().status === 'synced', 'settings did not synchronize');

  const receiver = await createRuntime(t, {
    clientId: 'host-debounce-reader',
    data: sharedData(),
    fetchImpl: s3.fetch,
  });
  await receiver.runtime.syncAllDataToS3();
  assert.ok(receiver.state.data.hosts.items[0].services.some((service) => service.id === 'new-service'));
  assert.equal(client.runtime.getSyncState().pending, false);
});
