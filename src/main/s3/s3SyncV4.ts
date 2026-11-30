import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import {
  normalizeS3EndpointBucket,
  signS3Request,
  type S3EndpointBucket,
  type S3SignedRequest,
  type S3SigningInput,
} from './s3Request';

const SYNC_VERSION = 4 as const;
const SCHEMA_VERSION = 4 as const;
const LAYOUT_VERSION = 4 as const;
const LAYOUT_PREFIX = 'service-manager/v4';
const MAX_MANIFEST_BYTES = 50 * 1024 * 1024;
const MAX_MANIFEST_OBJECT_BYTES = 72 * 1024 * 1024;
const MAX_HEAD_OBJECT_BYTES = 16 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MANIFEST_ENCRYPTION_INFO = Buffer.from('service-manager-s3-sync-v4-manifest', 'utf8');
const ENCRYPTION_AAD_PREFIX = 'service-manager-s3-object-v4\0';
const SYNC_ENCRYPTION_KEY_BYTES = 32;

/** Decrypted runtime manifests contain settings only. */
export interface S3V4ManifestData {
  schemaVersion: 4;
  hosts: Record<string, unknown>;
  proxy: Record<string, unknown>;
}

export interface ServiceManagerSyncManifestV4 {
  schemaVersion: 4;
  syncVersion: 4;
  layoutVersion: 4;
  app: 'service-manager';
  appVersion: string;
  revision: string;
  parentRevision?: string;
  clientId: string;
  createdAt: string;
  data: S3V4ManifestData;
}

export type S3V4ObjectType = 'manifest';

export interface EncryptedS3ObjectV4 {
  schemaVersion: 4;
  syncVersion: 4;
  layoutVersion: 4;
  objectType: S3V4ObjectType;
  objectId: string;
  encryption: {
    algorithm: 'AES-256-GCM';
    kdf: 'HKDF-SHA256';
    keySource: 'sync-key-v1';
    keyId: string;
    salt: string;
    iv: string;
    authTag: string;
  };
  ciphertext: string;
}

export interface S3SyncHeadV4 {
  schemaVersion: 4;
  syncVersion: 4;
  layoutVersion: 4;
  app: 'service-manager';
  revision: string;
  parentRevision?: string;
  clientId: string;
  createdAt: string;
  manifestSha256: string;
  encryptionKeyId: string;
}

export type S3V4SigningInput = S3SigningInput;
export type S3V4SignedRequest = S3SignedRequest;

export interface S3V4ObjectStoreOptions extends S3EndpointBucket {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  syncEncryptionKey: string;
  previousSyncEncryptionKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  createRandomBytes?: (size: number) => Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface S3V4ConnectionTestOptions extends S3EndpointBucket {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type S3V4HeadReadResult =
  | { status: 'missing' }
  | { status: 'found'; head: S3SyncHeadV4; etag: string };

export type S3V4ManifestReadResult =
  | { status: 'missing' }
  | {
    status: 'found';
    manifest: ServiceManagerSyncManifestV4;
    encrypted: EncryptedS3ObjectV4;
    manifestSha256: string;
    encryptionKeyId: string;
  };

export type S3V4ConditionalWriteResult =
  | { status: 'written'; etag?: string }
  | { status: 'conflict' };

export type S3V4ManifestWriteResult =
  | {
    status: 'written';
    manifestSha256: string;
    byteLength: number;
    etag?: string;
  }
  | { status: 'conflict' };

interface HttpResult {
  status: number;
  headers: Headers;
  body: Buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= 64
    && Number.isFinite(Date.parse(value));
}

function isoTimestamp(value: unknown, label: string): string {
  if (!isValidIsoTimestamp(value)) throw new Error(`${label} is invalid.`);
  return new Date(value).toISOString();
}

function normalizedIdentifier(value: unknown, label: string, maximumLength = 256): string {
  if (typeof value !== 'string' || !new RegExp(`^[A-Za-z0-9_-]{1,${maximumLength}}$`).test(value)) {
    throw new Error(`The S3 ${label} is invalid.`);
  }
  return value;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function digest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}

function cloneJsonRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} is invalid.`);
  try {
    measureBoundedJsonBytes(value, MAX_MANIFEST_BYTES);
    const cloned = JSON.parse(JSON.stringify(value)) as unknown;
    if (!isRecord(cloned)) throw new Error('invalid object');
    return cloned;
  } catch (error) {
    if (error instanceof Error && /too large to sync/.test(error.message)) throw error;
    throw new Error(`${label} is invalid.`);
  }
}

export function parseS3V4ManifestData(value: unknown): S3V4ManifestData {
  if (!isRecord(value) || value.schemaVersion !== SCHEMA_VERSION) {
    throw new Error('The S3 manifest data is invalid.');
  }
  const parsed: S3V4ManifestData = {
    schemaVersion: SCHEMA_VERSION,
    hosts: cloneJsonRecord(value.hosts, 'The S3 manifest Hosts data'),
    proxy: cloneJsonRecord(value.proxy, 'The S3 manifest Proxy data'),
  };
  measureBoundedJsonBytes(parsed, MAX_MANIFEST_BYTES);
  return parsed;
}

export function createServiceManagerSyncManifestV4(
  data: S3V4ManifestData,
  options: {
    appVersion: string;
    revision: string;
    parentRevision?: string;
    clientId: string;
    createdAt?: string;
  },
): ServiceManagerSyncManifestV4 {
  return parseServiceManagerSyncManifestV4({
    schemaVersion: SCHEMA_VERSION,
    syncVersion: SYNC_VERSION,
    layoutVersion: LAYOUT_VERSION,
    app: 'service-manager',
    appVersion: options.appVersion,
    revision: options.revision,
    ...(options.parentRevision ? { parentRevision: options.parentRevision } : {}),
    clientId: options.clientId,
    createdAt: options.createdAt ?? new Date().toISOString(),
    data,
  });
}

export function parseServiceManagerSyncManifestV4(value: unknown): ServiceManagerSyncManifestV4 {
  if (
    !isRecord(value)
    || value.schemaVersion !== SCHEMA_VERSION
    || value.syncVersion !== SYNC_VERSION
    || value.layoutVersion !== LAYOUT_VERSION
    || value.app !== 'service-manager'
    || typeof value.appVersion !== 'string'
    || !value.appVersion
    || value.appVersion.length > 128
  ) {
    throw new Error('The S3 sync manifest is invalid.');
  }
  const revision = normalizedIdentifier(value.revision, 'manifest revision', 256);
  const parentRevision = value.parentRevision === undefined
    ? undefined
    : normalizedIdentifier(value.parentRevision, 'parent manifest revision', 256);
  if (parentRevision === revision) throw new Error('The S3 sync manifest is invalid.');
  const parsed: ServiceManagerSyncManifestV4 = {
    schemaVersion: SCHEMA_VERSION,
    syncVersion: SYNC_VERSION,
    layoutVersion: LAYOUT_VERSION,
    app: 'service-manager',
    appVersion: value.appVersion,
    revision,
    ...(parentRevision ? { parentRevision } : {}),
    clientId: normalizedIdentifier(value.clientId, 'client identity', 128),
    createdAt: isoTimestamp(value.createdAt, 'The S3 manifest timestamp'),
    data: parseS3V4ManifestData(value.data),
  };
  measureBoundedJsonBytes(parsed, MAX_MANIFEST_BYTES);
  return parsed;
}

/** Generates a portable random key while still allowing user-defined passphrases. */
export function createS3SyncEncryptionKey(
  createBytes: (size: number) => Buffer = randomBytes,
): string {
  const bytes = createBytes(SYNC_ENCRYPTION_KEY_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.byteLength !== SYNC_ENCRYPTION_KEY_BYTES) {
    throw new Error('Secure Sync Encryption Key randomness is unavailable.');
  }
  return bytes.toString('base64url');
}

export function normalizeS3SyncEncryptionKey(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('The Sync Encryption Key must contain at least 9 characters.');
  }
  const normalized = value.trim();
  if (Array.from(normalized).length <= 8) {
    throw new Error('The Sync Encryption Key must contain at least 9 characters.');
  }
  return normalized;
}

function syncEncryptionKeyMaterial(value: unknown): Buffer {
  const normalized = normalizeS3SyncEncryptionKey(value);
  if (/^[A-Za-z0-9_-]{43}$/.test(normalized)) {
    const decoded = Buffer.from(normalized, 'base64url');
    if (decoded.byteLength === SYNC_ENCRYPTION_KEY_BYTES && decoded.toString('base64url') === normalized) {
      // Preserve the encryption identity of keys generated by earlier builds.
      return decoded;
    }
  }
  return Buffer.from(normalized, 'utf8');
}

export function getS3SyncEncryptionKeyId(value: unknown): string {
  return sha256Hex(syncEncryptionKeyMaterial(value));
}

export function hashS3V4Object(value: string | Buffer): string {
  return sha256Hex(value);
}

function deriveManifestKey(keyMaterial: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync(
    'sha256',
    keyMaterial,
    salt,
    MANIFEST_ENCRYPTION_INFO,
    32,
  ));
}

function strictBase64(value: unknown, maximumBytes: number, expectedBytes?: number): Buffer {
  const maximumCharacters = Math.ceil(maximumBytes / 3) * 4;
  if (
    typeof value !== 'string'
    || !value
    || value.length > maximumCharacters
    || value.length % 4 !== 0
  ) {
    throw new Error('invalid base64');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const bodyLength = value.length - padding;
  for (let index = 0; index < bodyLength; index += 1) {
    const code = value.charCodeAt(index);
    const valid = (code >= 0x41 && code <= 0x5a)
      || (code >= 0x61 && code <= 0x7a)
      || (code >= 0x30 && code <= 0x39)
      || code === 0x2b
      || code === 0x2f;
    if (!valid) throw new Error('invalid base64');
  }
  for (let index = bodyLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 0x3d) throw new Error('invalid base64');
  }
  const decoded = Buffer.from(value, 'base64');
  if (
    decoded.toString('base64') !== value
    || decoded.byteLength > maximumBytes
    || (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)
  ) {
    throw new Error('invalid base64');
  }
  return decoded;
}

export function parseEncryptedS3ObjectV4(value: unknown): EncryptedS3ObjectV4 {
  if (
    !isRecord(value)
    || value.schemaVersion !== SCHEMA_VERSION
    || value.syncVersion !== SYNC_VERSION
    || value.layoutVersion !== LAYOUT_VERSION
    || value.objectType !== 'manifest'
    || !isRecord(value.encryption)
    || value.encryption.algorithm !== 'AES-256-GCM'
    || value.encryption.kdf !== 'HKDF-SHA256'
  ) {
    throw new Error('The encrypted S3 object is invalid.');
  }
  const keySource = value.encryption.keySource;
  const keyId = value.encryption.keyId;
  if (
    keySource !== 'sync-key-v1'
    || typeof keyId !== 'string'
    || !/^[a-f0-9]{64}$/.test(keyId)
  ) {
    throw new Error('The encrypted S3 object is invalid.');
  }
  try {
    strictBase64(value.encryption.salt, 16, 16);
    strictBase64(value.encryption.iv, 12, 12);
    strictBase64(value.encryption.authTag, 16, 16);
    const ciphertext = strictBase64(value.ciphertext, MAX_MANIFEST_BYTES);
    if (ciphertext.byteLength === 0) throw new Error('empty ciphertext');
  } catch {
    throw new Error('The encrypted S3 object is invalid.');
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    syncVersion: SYNC_VERSION,
    layoutVersion: LAYOUT_VERSION,
    objectType: 'manifest',
    objectId: normalizedIdentifier(value.objectId, 'manifest object identity', 256),
    encryption: {
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA256',
      keySource,
      keyId,
      salt: value.encryption.salt as string,
      iv: value.encryption.iv as string,
      authTag: value.encryption.authTag as string,
    },
    ciphertext: value.ciphertext as string,
  };
}

function serializeManifestPlaintext(value: ServiceManagerSyncManifestV4): Buffer {
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  if (plaintext.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error('The S3 manifest is too large to sync.');
  }
  return plaintext;
}

function encryptParsedS3ManifestV4(
  value: ServiceManagerSyncManifestV4,
  keyMaterial: Buffer,
  createBytes: (size: number) => Buffer,
  keyId: string,
  serializedPlaintext?: Buffer,
): EncryptedS3ObjectV4 {
  const objectId = value.revision;
  const plaintext = serializedPlaintext ?? serializeManifestPlaintext(value);
  const salt = createBytes(16);
  const iv = createBytes(12);
  if (!Buffer.isBuffer(salt) || salt.byteLength !== 16 || !Buffer.isBuffer(iv) || iv.byteLength !== 12) {
    throw new Error('Secure S3 object randomness is unavailable.');
  }
  const cipher = createCipheriv('aes-256-gcm', deriveManifestKey(keyMaterial, salt), iv);
  cipher.setAAD(Buffer.from(`${ENCRYPTION_AAD_PREFIX}manifest\0${objectId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    schemaVersion: SCHEMA_VERSION,
    syncVersion: SYNC_VERSION,
    layoutVersion: LAYOUT_VERSION,
    objectType: 'manifest',
    objectId,
    encryption: {
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA256',
      keySource: 'sync-key-v1',
      keyId,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    },
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptParsedS3ManifestV4(
  envelope: EncryptedS3ObjectV4,
  keyMaterial: Buffer,
): ServiceManagerSyncManifestV4 {
  try {
    if (envelope.objectType !== 'manifest') throw new Error('object type mismatch');
    const salt = strictBase64(envelope.encryption.salt, 16, 16);
    const iv = strictBase64(envelope.encryption.iv, 12, 12);
    const authTag = strictBase64(envelope.encryption.authTag, 16, 16);
    const ciphertext = strictBase64(envelope.ciphertext, MAX_MANIFEST_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', deriveManifestKey(keyMaterial, salt), iv);
    decipher.setAAD(Buffer.from(`${ENCRYPTION_AAD_PREFIX}manifest\0${envelope.objectId}`, 'utf8'));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plaintext.byteLength > MAX_MANIFEST_BYTES) throw new Error('oversized plaintext');
    const raw = JSON.parse(plaintext.toString('utf8')) as unknown;
    const manifest = parseServiceManagerSyncManifestV4(raw);
    if (manifest.revision !== envelope.objectId) throw new Error('object identity mismatch');
    return manifest;
  } catch {
    throw new Error('The encrypted S3 manifest could not be decrypted.');
  }
}

export function encryptS3ManifestV4(
  value: ServiceManagerSyncManifestV4,
  syncEncryptionKey: string,
  createBytes: (size: number) => Buffer = randomBytes,
): EncryptedS3ObjectV4 {
  const normalizedKey = normalizeS3SyncEncryptionKey(syncEncryptionKey);
  const parsed = parseServiceManagerSyncManifestV4(value);
  return encryptParsedS3ManifestV4(
    parsed,
    syncEncryptionKeyMaterial(normalizedKey),
    createBytes,
    getS3SyncEncryptionKeyId(normalizedKey),
  );
}

export function decryptS3ManifestV4(
  value: unknown,
  encryptionKey: string,
): ServiceManagerSyncManifestV4 {
  try {
    if (!encryptionKey) throw new Error('missing key');
    const envelope = parseEncryptedS3ObjectV4(value);
    const keyMaterial = syncEncryptionKeyMaterial(encryptionKey);
    if (envelope.encryption.keyId !== sha256Hex(keyMaterial)) {
      throw new Error('key identity mismatch');
    }
    return decryptParsedS3ManifestV4(envelope, keyMaterial);
  } catch {
    throw new Error('The encrypted S3 manifest could not be decrypted.');
  }
}

export function serializeEncryptedS3ObjectV4(value: EncryptedS3ObjectV4): string {
  return JSON.stringify(parseEncryptedS3ObjectV4(value));
}

export function buildS3V4HeadObjectUrl(endpoint: unknown, bucket: unknown): string {
  const normalized = normalizeS3EndpointBucket(endpoint, bucket);
  return `${normalized.endpoint}/${normalized.bucket}/${LAYOUT_PREFIX}/head.json`;
}

export function buildS3V4ManifestObjectUrl(
  endpoint: unknown,
  bucket: unknown,
  revision: unknown,
): string {
  const normalized = normalizeS3EndpointBucket(endpoint, bucket);
  const id = normalizedIdentifier(revision, 'manifest revision', 256);
  return `${normalized.endpoint}/${normalized.bucket}/${LAYOUT_PREFIX}/manifests/${id}.json`;
}

export function createS3SyncHeadV4(
  manifest: ServiceManagerSyncManifestV4,
  manifestSha256: string,
  encryptionKeyId: string,
): S3SyncHeadV4 {
  const parsed = parseServiceManagerSyncManifestV4(manifest);
  return parseS3SyncHeadV4({
    schemaVersion: SCHEMA_VERSION,
    syncVersion: SYNC_VERSION,
    layoutVersion: LAYOUT_VERSION,
    app: 'service-manager',
    revision: parsed.revision,
    ...(parsed.parentRevision ? { parentRevision: parsed.parentRevision } : {}),
    clientId: parsed.clientId,
    createdAt: parsed.createdAt,
    manifestSha256,
    encryptionKeyId,
  });
}

export function parseS3SyncHeadV4(value: unknown): S3SyncHeadV4 {
  if (
    !isRecord(value)
    || value.schemaVersion !== SCHEMA_VERSION
    || value.syncVersion !== SYNC_VERSION
    || value.layoutVersion !== LAYOUT_VERSION
    || value.app !== 'service-manager'
  ) {
    throw new Error('The S3 v4 sync head is invalid.');
  }
  const revision = normalizedIdentifier(value.revision, 'manifest revision', 256);
  const parentRevision = value.parentRevision === undefined
    ? undefined
    : normalizedIdentifier(value.parentRevision, 'parent manifest revision', 256);
  if (parentRevision === revision) throw new Error('The S3 v4 sync head is invalid.');
  const encryptionKeyId = digest(value.encryptionKeyId, 'The Sync Encryption Key identity');
  return {
    schemaVersion: SCHEMA_VERSION,
    syncVersion: SYNC_VERSION,
    layoutVersion: LAYOUT_VERSION,
    app: 'service-manager',
    revision,
    ...(parentRevision ? { parentRevision } : {}),
    clientId: normalizedIdentifier(value.clientId, 'client identity', 128),
    createdAt: isoTimestamp(value.createdAt, 'The S3 v4 head timestamp'),
    manifestSha256: digest(value.manifestSha256, 'The S3 manifest digest'),
    encryptionKeyId,
  };
}

export function assertS3SyncHeadMatchesManifestV4(
  headValue: S3SyncHeadV4,
  manifestValue: ServiceManagerSyncManifestV4,
  manifestSha256: string,
): void {
  const head = parseS3SyncHeadV4(headValue);
  const manifest = parseServiceManagerSyncManifestV4(manifestValue);
  if (
    manifestSha256 !== head.manifestSha256
    || manifest.revision !== head.revision
    || manifest.parentRevision !== head.parentRevision
    || manifest.clientId !== head.clientId
    || manifest.createdAt !== head.createdAt
  ) {
    throw new Error('The S3 sync manifest does not match the shared head.');
  }
}

export function signS3V4Request(input: S3V4SigningInput): S3V4SignedRequest {
  return signS3Request(input);
}

function normalizedEtag(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length < 2
    || value.length > 512
    || value.trim() !== value
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error('The S3 object ETag is invalid.');
  }
  return value;
}

function safeS3ErrorCode(body: Buffer): string | undefined {
  return body.toString('utf8').slice(0, MAX_ERROR_BYTES)
    .match(/<Code>\s*([A-Za-z0-9._-]{1,128})\s*<\/Code>/i)?.[1];
}

function safeHttpError(status: number, body: Buffer, operation = 'S3 sync'): Error {
  const code = safeS3ErrorCode(body);
  return new Error(`${operation} failed (${status}${code ? ` ${code}` : ''}).`);
}

async function readBoundedBody(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
  operation = 'S3 sync',
): Promise<Buffer> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`The ${operation} response is too large.`);
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`The ${operation} response is too large.`);
      }
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Sends one signed GET for the canonical v4 head. A missing object is a
 * successful connectivity result because a newly configured bucket has no
 * head yet; a missing bucket remains an error. Existing head content is
 * deliberately neither parsed nor decrypted.
 */
export async function testS3V4Connection(options: S3V4ConnectionTestOptions): Promise<void> {
  const target = normalizeS3EndpointBucket(options.endpoint, options.bucket);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new Error('The S3 request timeout is invalid.');
  }
  const signed = signS3V4Request({
    method: 'GET',
    objectUrl: buildS3V4HeadObjectUrl(target.endpoint, target.bucket),
    region: options.region,
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    now: (options.now ?? (() => new Date()))(),
  });
  const controller = new AbortController();
  const abortFromOwner = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', abortFromOwner, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(signed.url, {
        method: 'GET',
        headers: signed.headers,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch {
      if (timedOut) throw new Error('S3 connection test timed out.');
      if (controller.signal.aborted) throw new Error('S3 connection test was cancelled.');
      throw new Error('S3 connection test request failed.');
    }
    if (response.status === 200) {
      await response.body?.cancel().catch(() => undefined);
    } else {
      const body = await readBoundedBody(response, MAX_ERROR_BYTES, controller.signal, 'S3 connection test');
      const missingHead = response.status === 404
        && safeS3ErrorCode(body) === 'NoSuchKey';
      if (!missingHead) throw safeHttpError(response.status, body, 'S3 connection test');
    }
    if (timedOut) throw new Error('S3 connection test timed out.');
    if (controller.signal.aborted) throw new Error('S3 connection test was cancelled.');
  } catch (error) {
    if (timedOut) throw new Error('S3 connection test timed out.');
    if (controller.signal.aborted) throw new Error('S3 connection test was cancelled.');
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abortFromOwner);
  }
}

function responseEtag(headers: Headers, required: boolean): string | undefined {
  const value = headers.get('etag');
  if (!value) {
    if (required) throw new Error('The S3 sync head response is missing an ETag.');
    return undefined;
  }
  return normalizedEtag(value);
}

function parseJsonBody(body: Buffer, label: string): unknown {
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new Error(`The S3 sync ${label} is invalid.`);
  }
}

export class S3V4ObjectStore {
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly createRandomBytes: (size: number) => Buffer;
  private readonly timeoutMs: number;
  private readonly syncEncryptionKeyMaterial: Buffer;
  private readonly syncEncryptionKeyId: string;
  private readonly previousSyncEncryptionKeyMaterial?: Buffer;
  private readonly previousSyncEncryptionKeyId?: string;
  private readonly activeControllers = new Set<AbortController>();

  public constructor(private readonly options: S3V4ObjectStoreOptions) {
    const target = normalizeS3EndpointBucket(options.endpoint, options.bucket);
    this.endpoint = target.endpoint;
    this.bucket = target.bucket;
    if (!options.region || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(options.region.trim())) {
      throw new Error('A valid S3 region is required.');
    }
    if (!options.accessKeyId || !options.secretAccessKey) throw new Error('S3 credentials are unavailable.');
    const normalizedSyncEncryptionKey = normalizeS3SyncEncryptionKey(options.syncEncryptionKey);
    this.syncEncryptionKeyMaterial = syncEncryptionKeyMaterial(normalizedSyncEncryptionKey);
    this.syncEncryptionKeyId = sha256Hex(this.syncEncryptionKeyMaterial);
    if (options.previousSyncEncryptionKey !== undefined) {
      const normalizedPreviousKey = normalizeS3SyncEncryptionKey(options.previousSyncEncryptionKey);
      this.previousSyncEncryptionKeyMaterial = syncEncryptionKeyMaterial(normalizedPreviousKey);
      this.previousSyncEncryptionKeyId = sha256Hex(this.previousSyncEncryptionKeyMaterial);
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.createRandomBytes = options.createRandomBytes ?? randomBytes;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 300_000) {
      throw new Error('The S3 request timeout is invalid.');
    }
  }

  public async getHead(): Promise<S3V4HeadReadResult> {
    const result = await this.request(
      'GET',
      buildS3V4HeadObjectUrl(this.endpoint, this.bucket),
      undefined,
      {},
      MAX_HEAD_OBJECT_BYTES,
    );
    if (result.status === 404) return { status: 'missing' };
    this.requireSuccess(result);
    return {
      status: 'found',
      head: parseS3SyncHeadV4(parseJsonBody(result.body, 'v4 head')),
      etag: responseEtag(result.headers, true) as string,
    };
  }

  public async getManifest(revision: string, expectedSha256?: string): Promise<S3V4ManifestReadResult> {
    const id = normalizedIdentifier(revision, 'manifest revision', 256);
    const expected = expectedSha256 === undefined
      ? undefined
      : digest(expectedSha256, 'The expected S3 manifest digest');
    const result = await this.request(
      'GET',
      buildS3V4ManifestObjectUrl(this.endpoint, this.bucket, id),
      undefined,
      {},
      MAX_MANIFEST_OBJECT_BYTES,
    );
    if (result.status === 404) return { status: 'missing' };
    this.requireSuccess(result);
    const manifestSha256 = hashS3V4Object(result.body);
    if (expected !== undefined && manifestSha256 !== expected) {
      throw new Error('The S3 sync manifest digest does not match the shared head.');
    }
    const encrypted = parseEncryptedS3ObjectV4(parseJsonBody(result.body, 'manifest'));
    if (encrypted.objectType !== 'manifest' || encrypted.objectId !== id) {
      throw new Error('The S3 sync manifest is invalid.');
    }
    const manifest = this.decryptManifest(encrypted);
    return {
      status: 'found',
      manifest,
      encrypted,
      manifestSha256,
      encryptionKeyId: encrypted.encryption.keyId,
    };
  }

  public async putManifest(manifestValue: ServiceManagerSyncManifestV4): Promise<S3V4ManifestWriteResult> {
    const manifest = parseServiceManagerSyncManifestV4(manifestValue);
    const plaintext = serializeManifestPlaintext(manifest);
    const encrypted = encryptParsedS3ManifestV4(
      manifest,
      this.syncEncryptionKeyMaterial,
      this.createRandomBytes,
      this.syncEncryptionKeyId,
      plaintext,
    );
    // This envelope was produced immediately above from already validated
    // plaintext, so avoid reparsing the complete base64 ciphertext solely to
    // serialize it for the owned PUT request.
    const body = JSON.stringify(encrypted);
    const manifestSha256 = hashS3V4Object(body);
    const byteLength = Buffer.byteLength(body, 'utf8');
    const result = await this.request(
      'PUT',
      buildS3V4ManifestObjectUrl(this.endpoint, this.bucket, manifest.revision),
      body,
      { ifNoneMatch: '*' },
    );
    if (result.status === 409 || result.status === 412) return { status: 'conflict' };
    this.requireSuccess(result);
    const etag = responseEtag(result.headers, false);
    return {
      status: 'written',
      manifestSha256,
      byteLength,
      ...(etag ? { etag } : {}),
    };
  }

  public async putHead(headValue: S3SyncHeadV4, expectedEtag?: string): Promise<S3V4ConditionalWriteResult> {
    const head = parseS3SyncHeadV4(headValue);
    if (head.encryptionKeyId !== this.syncEncryptionKeyId) {
      throw new Error('The S3 sync head must use the active Sync Encryption Key.');
    }
    const body = JSON.stringify(head);
    const conditions = expectedEtag === undefined
      ? { ifNoneMatch: '*' as const }
      : { ifMatch: normalizedEtag(expectedEtag) };
    const result = await this.request(
      'PUT',
      buildS3V4HeadObjectUrl(this.endpoint, this.bucket),
      body,
      conditions,
    );
    if (result.status === 409 || result.status === 412) return { status: 'conflict' };
    this.requireSuccess(result);
    const etag = responseEtag(result.headers, false);
    return { status: 'written', ...(etag ? { etag } : {}) };
  }

  public abortActiveRequests(): void {
    for (const controller of this.activeControllers) controller.abort();
  }

  private decryptManifest(encrypted: EncryptedS3ObjectV4): ServiceManagerSyncManifestV4 {
    const keyId = encrypted.encryption.keyId;
    if (keyId === this.syncEncryptionKeyId) {
      return decryptParsedS3ManifestV4(encrypted, this.syncEncryptionKeyMaterial);
    }
    if (this.previousSyncEncryptionKeyMaterial && keyId === this.previousSyncEncryptionKeyId) {
      return decryptParsedS3ManifestV4(encrypted, this.previousSyncEncryptionKeyMaterial);
    }
    throw new Error('The Sync Encryption Key does not match the S3 data.');
  }

  private requireSuccess(result: HttpResult): void {
    if (result.status < 200 || result.status >= 300) throw safeHttpError(result.status, result.body);
  }

  private async request(
    method: 'GET' | 'PUT',
    objectUrl: string,
    body: string | undefined,
    conditions: { ifMatch?: string; ifNoneMatch?: '*' },
    successBodyLimit?: number,
  ): Promise<HttpResult> {
    const signed = signS3V4Request({
      method,
      objectUrl,
      region: this.options.region.trim(),
      accessKeyId: this.options.accessKeyId,
      secretAccessKey: this.options.secretAccessKey,
      ...(body !== undefined ? { payload: body } : {}),
      ...conditions,
      now: this.now(),
    });
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const abortFromOwner = (): void => controller.abort();
    if (this.options.signal?.aborted) controller.abort();
    else this.options.signal?.addEventListener('abort', abortFromOwner, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(signed.url, {
          method,
          headers: signed.headers,
          ...(body !== undefined ? { body } : {}),
          signal: controller.signal,
          redirect: 'manual',
        });
      } catch {
        if (timedOut) throw new Error('S3 sync timed out.');
        if (controller.signal.aborted) throw new Error('S3 sync was cancelled.');
        throw new Error('S3 sync request failed.');
      }
      const expectedWithoutBody = (method === 'PUT' && response.status >= 200 && response.status < 300)
        || response.status === 404
        || response.status === 409
        || response.status === 412;
      let responseBody: Buffer;
      if (expectedWithoutBody) {
        await response.body?.cancel().catch(() => undefined);
        responseBody = Buffer.alloc(0);
      } else {
        const limit = response.status >= 200 && response.status < 300
          ? (successBodyLimit ?? MAX_ERROR_BYTES)
          : MAX_ERROR_BYTES;
        responseBody = await readBoundedBody(response, limit, controller.signal);
      }
      if (timedOut) throw new Error('S3 sync timed out.');
      if (controller.signal.aborted) throw new Error('S3 sync was cancelled.');
      return { status: response.status, headers: response.headers, body: responseBody };
    } catch (error) {
      if (timedOut) throw new Error('S3 sync timed out.');
      if (controller.signal.aborted) throw new Error('S3 sync was cancelled.');
      throw error;
    } finally {
      clearTimeout(timeout);
      this.options.signal?.removeEventListener('abort', abortFromOwner);
      this.activeControllers.delete(controller);
    }
  }
}

function measureBoundedJsonBytes(
  value: unknown,
  maximumBytes: number,
  oversizedMessage = 'The application data snapshot is too large to sync.',
): number {
  let bytes = 0;
  const ancestors = new WeakSet<object>();
  const add = (amount: number): void => {
    bytes += amount;
    if (bytes > maximumBytes) throw new Error(oversizedMessage);
  };
  const addString = (text: string): void => {
    add(Buffer.byteLength(JSON.stringify(text), 'utf8'));
  };
  const visit = (candidate: unknown, arrayItem = false): void => {
    if (candidate === undefined || typeof candidate === 'function' || typeof candidate === 'symbol') {
      if (arrayItem) add(4);
      return;
    }
    if (candidate === null || typeof candidate !== 'object') {
      if (typeof candidate === 'bigint') throw new Error('Snapshot data could not be serialized.');
      const serialized = JSON.stringify(candidate);
      if (serialized === undefined) throw new Error('Snapshot data could not be serialized.');
      add(Buffer.byteLength(serialized, 'utf8'));
      return;
    }
    if (ancestors.has(candidate)) throw new Error('Snapshot data could not be serialized.');
    ancestors.add(candidate);
    try {
      if (Array.isArray(candidate)) {
        add(2);
        if (candidate.length > 0) {
          add(candidate.length - 1);
          for (let index = 0; index < candidate.length; index += 1) visit(candidate[index], true);
        }
        return;
      }
      const prototype = Object.getPrototypeOf(candidate);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error('Snapshot data could not be serialized.');
      }
      add(2);
      let written = 0;
      for (const [key, item] of Object.entries(candidate)) {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        if (written > 0) add(1);
        addString(key);
        add(1);
        visit(item);
        written += 1;
      }
    } finally {
      ancestors.delete(candidate);
    }
  };
  visit(value);
  return bytes;
}
