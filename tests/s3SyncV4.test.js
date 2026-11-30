const assert = require('node:assert/strict');
const test = require('node:test');

const {
  S3V4ObjectStore,
  assertS3SyncHeadMatchesManifestV4,
  buildS3V4HeadObjectUrl,
  buildS3V4ManifestObjectUrl,
  createS3SyncHeadV4,
  createS3SyncEncryptionKey,
  createServiceManagerSyncManifestV4,
  decryptS3ManifestV4,
  encryptS3ManifestV4,
  hashS3V4Object,
  getS3SyncEncryptionKeyId,
  normalizeS3SyncEncryptionKey,
  parseS3V4ManifestData,
  serializeEncryptedS3ObjectV4,
  signS3V4Request,
} = require('../dist/main/s3/s3SyncV4');

const ENDPOINT = 'https://s3.example.test';
const BUCKET = 'service-manager';
const ACCESS_KEY = 'AKIDEXAMPLE';
const SECRET_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const SYNC_KEY = Buffer.alloc(32, 0x5a).toString('base64url');
const NOW = new Date('2026-07-19T04:05:06.000Z');

function manifestData(overrides = {}) {
  return {
    schemaVersion: 4,
    hosts: {
      schemaVersion: 1,
      items: [{
        id: 'host-private-stable-id',
        name: 'Deploy production',
        sshHost: 'private.example.test',
        sshPort: 22,
        username: 'developer',
        authType: 'password',
        password: 'highly-sensitive-password',
        jumpHosts: [],
        forwards: [],
        services: [],
      }],
    },
    proxy: { schemaVersion: 1, settings: { mode: 'rule', customRules: [] } },
    ...overrides,
  };
}

function manifest(data = manifestData(), overrides = {}) {
  return createServiceManagerSyncManifestV4(data, {
    appVersion: '0.3.19',
    revision: 'manifest-revision-2',
    parentRevision: 'manifest-revision-1',
    clientId: 'client-home',
    createdAt: NOW.toISOString(),
    ...overrides,
  });
}

const deterministicBytes = (size) => Buffer.alloc(size, size);

function storeOptions(overrides = {}) {
  return {
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: 'us-east-1',
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    syncEncryptionKey: SYNC_KEY,
    now: () => NOW,
    createRandomBytes: deterministicBytes,
    ...overrides,
  };
}

test('S3 v4 uses isolated settings head and immutable manifest paths', () => {
  assert.equal(
    buildS3V4HeadObjectUrl(ENDPOINT, BUCKET),
    `${ENDPOINT}/${BUCKET}/service-manager/v4/head.json`,
  );
  assert.equal(
    buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, 'manifest-revision-2'),
    `${ENDPOINT}/${BUCKET}/service-manager/v4/manifests/manifest-revision-2.json`,
  );
  assert.throws(() => buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, '../revision'), /revision is invalid/);
  for (const url of [
    buildS3V4HeadObjectUrl(ENDPOINT, BUCKET),
    buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, 'manifest-revision-2'),
  ]) {
    assert.doesNotMatch(url, /service-manager\/v[1-3]\//);
    assert.doesNotMatch(url, /notes|notes-trees|database\.sqlite/);
  }
});

test('Sync Encryption Keys accept user passphrases while generated keys retain stable identities', () => {
  const generated = createS3SyncEncryptionKey((size) => Buffer.alloc(size, 0xa5));
  assert.equal(generated, Buffer.alloc(32, 0xa5).toString('base64url'));
  assert.equal(normalizeS3SyncEncryptionKey(generated), generated);
  assert.equal(getS3SyncEncryptionKeyId(generated), getS3SyncEncryptionKeyId(generated));
  assert.equal(getS3SyncEncryptionKeyId(generated).length, 64);
  assert.equal(normalizeS3SyncEncryptionKey('  shared key 2026!  '), 'shared key 2026!');
  assert.equal(normalizeS3SyncEncryptionKey('九个字符的同步密钥示例'), '九个字符的同步密钥示例');
  assert.equal(getS3SyncEncryptionKeyId('shared key 2026!').length, 64);
  for (const invalid of ['', '12345678', '  12345678  ', null]) {
    assert.throws(() => normalizeS3SyncEncryptionKey(invalid), /at least 9 characters/);
  }
  assert.throws(
    () => createS3SyncEncryptionKey(() => Buffer.alloc(31)),
    /randomness is unavailable/,
  );
});

test('S3 v4 encrypts settings with a user-defined Sync Encryption Key', () => {
  const value = manifest();
  const passphrase = 'shared key 2026!';
  const encrypted = encryptS3ManifestV4(value, passphrase, deterministicBytes);
  assert.equal(encrypted.encryption.keyId, getS3SyncEncryptionKeyId(passphrase));
  assert.deepEqual(decryptS3ManifestV4(encrypted, passphrase), value);
  assert.throws(() => decryptS3ManifestV4(encrypted, 'different key 2026!'), /could not be decrypted/);
});

test('S3 v4 binds the encrypted settings manifest to its type and revision identity', () => {
  const value = manifest();
  const encrypted = encryptS3ManifestV4(value, SYNC_KEY, deterministicBytes);
  const serialized = serializeEncryptedS3ObjectV4(encrypted);

  assert.deepEqual(decryptS3ManifestV4(encrypted, SYNC_KEY), value);
  assert.equal(encrypted.objectType, 'manifest');
  assert.equal(encrypted.objectId, value.revision);
  assert.equal(encrypted.encryption.keySource, 'sync-key-v1');
  assert.equal(encrypted.encryption.keyId, getS3SyncEncryptionKeyId(SYNC_KEY));
  const { keySource: _keySource, keyId: _keyId, ...encryptionWithoutKeyIdentity } = encrypted.encryption;
  assert.throws(
    () => decryptS3ManifestV4({ ...encrypted, encryption: encryptionWithoutKeyIdentity }, SYNC_KEY),
    /could not be decrypted/,
  );
  assert.doesNotMatch(serialized, /Deploy production|highly-sensitive-password|host-private-stable-id/);
  assert.throws(
    () => decryptS3ManifestV4({ ...encrypted, objectId: 'another-manifest-revision' }, SYNC_KEY),
    /could not be decrypted/,
  );
  assert.throws(
    () => decryptS3ManifestV4({ ...encrypted, objectType: 'other' }, SYNC_KEY),
    /could not be decrypted/,
  );
  assert.throws(() => decryptS3ManifestV4(encrypted, 'different-secret'), /could not be decrypted/);
});

test('S3 v4 manifest data contains only Hosts and Proxy settings', () => {
  const value = manifestData();
  const parsed = parseS3V4ManifestData({
    ...value,
    unrelated: { ignored: true },
  });
  assert.deepEqual(parsed, value);
  assert.equal('unrelated' in parsed, false);
  assert.throws(() => parseS3V4ManifestData({ ...value, schemaVersion: 3 }), /manifest data is invalid/);
  assert.throws(() => parseS3V4ManifestData({ ...value, hosts: null }), /Hosts data is invalid/);
  assert.throws(() => parseS3V4ManifestData({ ...value, proxy: [] }), /Proxy data is invalid/);
  assert.throws(
    () => createServiceManagerSyncManifestV4({ ...value, schemaVersion: 3 }, {
      appVersion: '0.3.19',
      revision: 'invalid-wire',
      clientId: 'invalid-client',
      createdAt: NOW.toISOString(),
    }),
    /manifest data is invalid/,
  );
});

test('S3 v4 settings manifest is bound to its head digest and metadata', () => {
  const value = manifest();
  const encrypted = encryptS3ManifestV4(value, SYNC_KEY, deterministicBytes);
  const serialized = serializeEncryptedS3ObjectV4(encrypted);
  const sha256 = hashS3V4Object(serialized);
  const head = createS3SyncHeadV4(value, sha256, getS3SyncEncryptionKeyId(SYNC_KEY));

  assert.deepEqual(decryptS3ManifestV4(encrypted, SYNC_KEY), value);
  assert.equal(value.schemaVersion, 4);
  assert.equal(value.syncVersion, 4);
  assert.equal(value.layoutVersion, 4);
  assert.deepEqual(Object.keys(value.data), ['schemaVersion', 'hosts', 'proxy']);
  assert.doesNotThrow(() => assertS3SyncHeadMatchesManifestV4(head, value, sha256));
  assert.throws(
    () => assertS3SyncHeadMatchesManifestV4({ ...head, encryptionKeyId: undefined }, value, sha256),
    /Key identity is invalid/,
  );
  assert.throws(
    () => assertS3SyncHeadMatchesManifestV4({ ...head, manifestSha256: '0'.repeat(64) }, value, sha256),
    /does not match the shared head/,
  );
  assert.throws(
    () => assertS3SyncHeadMatchesManifestV4({ ...head, revision: 'different-revision' }, value, sha256),
    /does not match the shared head/,
  );
});

test('S3 v4 SigV4 signs the settings head and conditional writes', () => {
  const signed = signS3V4Request({
    method: 'PUT',
    objectUrl: buildS3V4HeadObjectUrl(ENDPOINT, BUCKET),
    region: 'us-east-1',
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
    syncEncryptionKey: SYNC_KEY,
    payload: '{"revision":"manifest-revision-2"}',
    ifMatch: '"head-etag"',
    now: NOW,
  });
  assert.match(signed.canonicalRequest, /\/service-manager\/service-manager\/v4\/head\.json/);
  assert.doesNotMatch(signed.canonicalRequest, /\/v[1-3]\//);
  assert.equal(signed.headers['if-match'], '"head-etag"');
  assert.match(signed.headers.authorization, /if-match/);
});

test('S3 v4 object store writes an immutable settings manifest then CAS-publishes the head', async () => {
  const calls = [];
  const objects = new Map();
  let headEtag;
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'GET') {
      const body = objects.get(url);
      if (body === undefined) return new Response('', { status: 404 });
      return new Response(body, {
        status: 200,
        headers: { etag: url.endsWith('/head.json') ? headEtag : '"immutable-etag"' },
      });
    }
    if (url.endsWith('/head.json')) {
      if (headEtag === undefined) {
        if (options.headers['if-none-match'] !== '*') return new Response('', { status: 412 });
      } else if (options.headers['if-match'] !== headEtag) {
        return new Response('', { status: 412 });
      }
      objects.set(url, options.body);
      headEtag = headEtag === undefined ? '"head-1"' : '"head-2"';
      return new Response('', { status: 200, headers: { etag: headEtag } });
    }
    if (objects.has(url) || options.headers['if-none-match'] !== '*') {
      return new Response('', { status: 412 });
    }
    objects.set(url, options.body);
    return new Response('', { status: 200, headers: { etag: '"immutable-etag"' } });
  };
  const store = new S3V4ObjectStore(storeOptions({ fetchImpl }));

  assert.deepEqual(await store.getHead(), { status: 'missing' });
  const manifestValue = manifest();
  const manifestWrite = await store.putManifest(manifestValue);
  assert.equal(manifestWrite.status, 'written');
  assert.equal(
    calls.at(-1).options.body,
    serializeEncryptedS3ObjectV4(encryptS3ManifestV4(manifestValue, SYNC_KEY, deterministicBytes)),
    'the optimized owned PUT path must preserve the exact manifest wire envelope',
  );
  assert.equal(calls.at(-1).options.headers['if-none-match'], '*');
  assert.equal((await store.putManifest(manifestValue)).status, 'conflict');

  const head = createS3SyncHeadV4(
    manifestValue,
    manifestWrite.manifestSha256,
    getS3SyncEncryptionKeyId(SYNC_KEY),
  );
  assert.deepEqual(await store.putHead(head), { status: 'written', etag: '"head-1"' });
  assert.deepEqual(await store.putHead(head, '"stale"'), { status: 'conflict' });
  assert.deepEqual(await store.putHead(head, '"head-1"'), { status: 'written', etag: '"head-2"' });

  const remoteHead = await store.getHead();
  assert.equal(remoteHead.status, 'found');
  assert.deepEqual(remoteHead.head, head);
  const remoteManifest = await store.getManifest(head.revision, head.manifestSha256);
  assert.equal(remoteManifest.status, 'found');
  assert.deepEqual(remoteManifest.manifest, manifestValue);
  assert.equal(calls.every(({ url }) => url.includes('/service-manager/v4/')), true);
  assert.equal(calls.every(({ url }) => /\/head\.json$|\/manifests\//.test(url)), true);
  assert.equal(calls.some(({ url }) => /\/service-manager\/v[1-3]\//.test(url)), false);
});

test('S3 v4 object store validates manifest digests and bounds response bodies', async () => {
  const value = manifest();
  const body = serializeEncryptedS3ObjectV4(encryptS3ManifestV4(value, SYNC_KEY, deterministicBytes));
  const digestStore = new S3V4ObjectStore(storeOptions({
    fetchImpl: async () => new Response(body, { status: 200 }),
  }));
  await assert.rejects(
    digestStore.getManifest(value.revision, '0'.repeat(64)),
    /digest does not match the shared head/,
  );

  const boundedStore = new S3V4ObjectStore(storeOptions({
    fetchImpl: async () => new Response('{}', {
      status: 200,
      headers: { 'content-length': String(73 * 1024 * 1024) },
    }),
  }));
  await assert.rejects(boundedStore.getManifest(value.revision), /response is too large/);
});

test('S3 v4 object store reads the previous key but writes only with the active key', async () => {
  const objects = new Map();
  let headEtag;
  const fetchImpl = async (url, options = {}) => {
    if ((options.method ?? 'GET') === 'GET') {
      const body = objects.get(url);
      if (body === undefined) return new Response('', { status: 404 });
      return new Response(body, { status: 200, headers: { etag: headEtag ?? '"manifest-etag"' } });
    }
    if (url.endsWith('/head.json')) {
      objects.set(url, options.body);
      headEtag = '"rotated-head"';
      return new Response('', { status: 200, headers: { etag: headEtag } });
    }
    objects.set(url, options.body);
    return new Response('', { status: 200, headers: { etag: '"manifest-etag"' } });
  };
  const previousKey = Buffer.alloc(32, 0x41).toString('base64url');
  const currentKey = Buffer.alloc(32, 0x42).toString('base64url');
  const previousStore = new S3V4ObjectStore(storeOptions({ syncEncryptionKey: previousKey, fetchImpl }));
  const original = manifest();
  const written = await previousStore.putManifest(original);
  await previousStore.putHead(createS3SyncHeadV4(
    original,
    written.manifestSha256,
    getS3SyncEncryptionKeyId(previousKey),
  ));

  const rotatedStore = new S3V4ObjectStore(storeOptions({
    syncEncryptionKey: currentKey,
    previousSyncEncryptionKey: previousKey,
    fetchImpl,
  }));
  const loaded = await rotatedStore.getManifest(original.revision, written.manifestSha256);
  assert.equal(loaded.status, 'found');
  assert.deepEqual(loaded.manifest, original);
  const rotated = manifest(manifestData(), { revision: 'manifest-revision-3' });
  const rotatedWrite = await rotatedStore.putManifest(rotated);
  const envelope = JSON.parse(objects.get(buildS3V4ManifestObjectUrl(ENDPOINT, BUCKET, rotated.revision)));
  assert.equal(envelope.encryption.keyId, getS3SyncEncryptionKeyId(currentKey));
  assert.throws(
    () => createS3SyncHeadV4(rotated, rotatedWrite.manifestSha256, 'invalid'),
    /Key identity is invalid/,
  );
});

test('S3 v4 object store cancels owned requests and enforces its timeout', async () => {
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const owner = new AbortController();
  const store = new S3V4ObjectStore(storeOptions({
    signal: owner.signal,
    fetchImpl: async (_url, options) => {
      requestStarted();
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('credential-bearing request')), { once: true });
      });
    },
  }));
  const pending = store.getHead();
  await started;
  owner.abort();
  await assert.rejects(pending, /^Error: S3 sync was cancelled\.$/);

  const timed = new S3V4ObjectStore(storeOptions({
    timeoutMs: 10,
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true });
    }),
  }));
  await assert.rejects(timed.getHead(), /^Error: S3 sync timed out\.$/);
});
