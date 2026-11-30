import { isDeepStrictEqual } from 'node:util';
import type {
  AuthType,
  HostConfig,
  JumpHostConfig,
  ProxyCustomRule,
  ProxyMode,
  ProxySettings,
} from '../../shared/types';
import { normalizeProxyCustomRules } from '../proxy/proxyExceptions';

export const S3_SHARED_DATA_SCHEMA_VERSION = 2 as const;

const MAX_HOSTS = 10_000;
const MAX_JUMP_HOSTS = 64;
const MAX_HOST_CHILDREN = 10_000;
const MAX_ID_CHARACTERS = 128;
const MAX_SHORT_TEXT_CHARACTERS = 16_384;
const MAX_COMMAND_CHARACTERS = 1_048_576;
const MAX_CREDENTIAL_CHARACTERS = 4 * 1_048_576;
const MAX_SUBSCRIPTION_CHARACTERS = 20 * 1_048_576;
const MAX_PROXY_SELECTIONS = 10_000;
const MAX_PROXY_RULES = 10_000;
const PROXY_MODES = new Set<ProxyMode>(['direct', 'rule', 'global']);

export interface S3SharedForwardRule {
  id: string;
  name?: string;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
}

export interface S3SharedServiceConfig {
  id: string;
  name: string;
  startCommand: string;
  port: number;
  forwardLocalPort?: number;
}

export interface S3SharedHostConfig {
  forwardAgent?: boolean;
  id: string;
  name: string;
  sshHost: string;
  sshPort: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  jumpHosts: JumpHostConfig[];
  forwards: S3SharedForwardRule[];
  services: S3SharedServiceConfig[];
}

export interface S3SharedProxySettings {
  mode: ProxyMode;
  selectedProxies?: Record<string, string>;
  customRules: ProxyCustomRule[];
  subscriptionUpdatedAt?: string;
  proxyCount?: number;
}

/** Only Hosts and Proxy settings participate in application-data sync. */
export interface S3SharedAppData {
  schemaVersion: typeof S3_SHARED_DATA_SCHEMA_VERSION;
  hosts: {
    schemaVersion: 1;
    items: S3SharedHostConfig[];
  };
  proxy: {
    schemaVersion: 1;
    settings: S3SharedProxySettings;
    subscriptionYaml?: string;
  };
}

export interface S3SharedDataSource {
  hosts: HostConfig[];
  proxy: {
    settings: ProxySettings;
    subscriptionYaml?: string;
  };
}

export interface S3SharedDataMergeResult {
  data: S3SharedAppData;
  discardedLocalSections: Array<'hosts' | 'proxy'>;
}

export interface S3LocalApplyStage {
  hosts: HostConfig[];
  proxy: {
    settings: ProxySettings;
    subscriptionYaml?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requiredText(value: unknown, label: string, maximum = MAX_SHORT_TEXT_CHARACTERS): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum) throw new Error(`${label} is invalid.`);
  return normalized;
}

function optionalText(
  value: unknown,
  label: string,
  maximum = MAX_SHORT_TEXT_CHARACTERS,
  trim = false,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${label} must be text.`);
  const normalized = trim ? value.trim() : value;
  if (!normalized || normalized.length > maximum) throw new Error(`${label} is invalid.`);
  return normalized;
}

function stableId(value: unknown, label: string): string {
  const id = requiredText(value, label, MAX_ID_CHARACTERS);
  if (/[\u0000-\u001f\u007f]/.test(id)) throw new Error(`${label} is invalid.`);
  return id;
}

function port(value: unknown, label: string, allowZero = false): number {
  if (!Number.isInteger(value) || Number(value) < (allowZero ? 0 : 1) || Number(value) > 65_535) {
    throw new Error(`${label} is invalid.`);
  }
  return Number(value);
}

function isoTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > 64) throw new Error(`${label} is invalid.`);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`${label} is invalid.`);
  return parsed.toISOString();
}

function authType(value: unknown, label: string): AuthType {
  if (value !== 'password' && value !== 'privateKey') throw new Error(`${label} is invalid.`);
  return value;
}

function boundedArray(value: unknown, label: string, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new Error(`${label} is invalid.`);
  return value;
}

function assertUniqueId(ids: Set<string>, id: string, label: string): void {
  if (ids.has(id)) throw new Error(`${label} contains a duplicate ID.`);
  ids.add(id);
}

function parseJumpHost(value: unknown, index: number): JumpHostConfig {
  if (!isRecord(value)) throw new Error(`Jump host ${index + 1} is invalid.`);
  const parsed: JumpHostConfig = {
    sshHost: requiredText(value.sshHost, `Jump host ${index + 1} SSH host`),
    sshPort: port(value.sshPort, `Jump host ${index + 1} SSH port`),
    username: requiredText(value.username, `Jump host ${index + 1} username`),
    authType: authType(value.authType, `Jump host ${index + 1} authentication type`),
    ...(optionalText(value.password, `Jump host ${index + 1} password`, MAX_CREDENTIAL_CHARACTERS) !== undefined
      ? { password: value.password as string }
      : {}),
    ...(optionalText(value.privateKey, `Jump host ${index + 1} private key`, MAX_CREDENTIAL_CHARACTERS) !== undefined
      ? { privateKey: value.privateKey as string }
      : {}),
    ...(optionalText(value.passphrase, `Jump host ${index + 1} passphrase`, MAX_CREDENTIAL_CHARACTERS) !== undefined
      ? { passphrase: value.passphrase as string }
      : {}),
  };
  if (parsed.authType === 'password' ? !parsed.password : !parsed.privateKey) {
    throw new Error(`Jump host ${index + 1} credentials are invalid.`);
  }
  return parsed;
}

function parseSharedForward(value: unknown, index: number): S3SharedForwardRule {
  if (!isRecord(value)) throw new Error(`Forward ${index + 1} is invalid.`);
  const name = optionalText(value.name, `Forward ${index + 1} name`, MAX_SHORT_TEXT_CHARACTERS, true);
  return {
    id: stableId(value.id, `Forward ${index + 1} ID`),
    ...(name ? { name } : {}),
    localHost: requiredText(value.localHost, `Forward ${index + 1} local host`),
    localPort: port(value.localPort, `Forward ${index + 1} local port`),
    remoteHost: requiredText(value.remoteHost, `Forward ${index + 1} remote host`),
    remotePort: port(value.remotePort, `Forward ${index + 1} remote port`),
  };
}

function parseSharedService(value: unknown, index: number): S3SharedServiceConfig {
  if (!isRecord(value)) throw new Error(`Service ${index + 1} is invalid.`);
  const servicePort = port(value.port, `Service ${index + 1} port`, true);
  const forwardLocalPort = value.forwardLocalPort === undefined
    ? undefined
    : port(value.forwardLocalPort, `Service ${index + 1} forward port`);
  return {
    id: stableId(value.id, `Service ${index + 1} ID`),
    name: requiredText(value.name, `Service ${index + 1} name`),
    startCommand: requiredText(value.startCommand, `Service ${index + 1} command`, MAX_COMMAND_CHARACTERS),
    port: servicePort,
    ...(servicePort !== 0 && forwardLocalPort !== undefined ? { forwardLocalPort } : {}),
  };
}

function parseSharedHost(value: unknown, index: number): S3SharedHostConfig {
  if (!isRecord(value)) throw new Error(`Host ${index + 1} is invalid.`);
  const jumpHosts = boundedArray(value.jumpHosts, `Host ${index + 1} jump hosts`, MAX_JUMP_HOSTS)
    .map(parseJumpHost);
  const forwardIds = new Set<string>();
  const forwards = boundedArray(value.forwards, `Host ${index + 1} forwards`, MAX_HOST_CHILDREN)
    .map(parseSharedForward);
  forwards.forEach((forward) => assertUniqueId(forwardIds, forward.id, `Host ${index + 1} forwards`));
  const serviceIds = new Set<string>();
  const services = boundedArray(value.services, `Host ${index + 1} services`, MAX_HOST_CHILDREN)
    .map(parseSharedService);
  services.forEach((service) => assertUniqueId(serviceIds, service.id, `Host ${index + 1} services`));
  const password = optionalText(value.password, `Host ${index + 1} password`, MAX_CREDENTIAL_CHARACTERS);
  const privateKey = optionalText(value.privateKey, `Host ${index + 1} private key`, MAX_CREDENTIAL_CHARACTERS);
  const passphrase = optionalText(value.passphrase, `Host ${index + 1} passphrase`, MAX_CREDENTIAL_CHARACTERS);
  if (value.forwardAgent !== undefined && typeof value.forwardAgent !== 'boolean') {
    throw new Error('Invalid SSH agent forwarding setting.');
  }
  const parsed: S3SharedHostConfig = {
    ...(value.forwardAgent !== undefined ? { forwardAgent: value.forwardAgent as boolean } : {}),
    id: stableId(value.id, `Host ${index + 1} ID`),
    name: requiredText(value.name, `Host ${index + 1} name`),
    sshHost: requiredText(value.sshHost, `Host ${index + 1} SSH host`),
    sshPort: port(value.sshPort, `Host ${index + 1} SSH port`),
    username: requiredText(value.username, `Host ${index + 1} username`),
    authType: authType(value.authType, `Host ${index + 1} authentication type`),
    ...(password !== undefined ? { password } : {}),
    ...(privateKey !== undefined ? { privateKey } : {}),
    ...(passphrase !== undefined ? { passphrase } : {}),
    jumpHosts,
    forwards,
    services,
  };
  if (parsed.authType === 'password' ? !parsed.password : !parsed.privateKey) {
    throw new Error(`Host ${index + 1} credentials are invalid.`);
  }
  return parsed;
}

function parseHosts(value: unknown): S3SharedAppData['hosts'] {
  if (!isRecord(value) || value.schemaVersion !== 1) throw new Error('Shared Hosts data is invalid.');
  const ids = new Set<string>();
  const forwardIds = new Set<string>();
  const items = boundedArray(value.items, 'Shared Hosts data', MAX_HOSTS).map(parseSharedHost);
  items.forEach((host) => {
    assertUniqueId(ids, host.id, 'Shared Hosts data');
    host.forwards.forEach((forward) => assertUniqueId(forwardIds, forward.id, 'Shared Hosts forwards'));
  });
  return { schemaVersion: 1, items };
}

function parseSelectedProxies(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length > MAX_PROXY_SELECTIONS) {
    throw new Error('Shared Proxy selections are invalid.');
  }
  const selectedProxies: Record<string, string> = {};
  for (const [group, candidate] of Object.entries(value)) {
    const normalizedGroup = requiredText(group, 'Shared Proxy selection group');
    const normalizedCandidate = requiredText(candidate, 'Shared Proxy selection candidate');
    if (Object.prototype.hasOwnProperty.call(selectedProxies, normalizedGroup)) {
      throw new Error('Shared Proxy selections contain a duplicate group.');
    }
    Object.defineProperty(selectedProxies, normalizedGroup, {
      value: normalizedCandidate,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.keys(selectedProxies).length > 0 ? selectedProxies : undefined;
}

function parseProxyRule(value: unknown, index: number): ProxyCustomRule {
  if (!isRecord(value)) throw new Error(`Shared Proxy rule ${index + 1} is invalid.`);
  stableId(value.id, `Shared Proxy rule ${index + 1} ID`);
  const normalized = normalizeProxyCustomRules([value as unknown as ProxyCustomRule])[0];
  if (normalized.id !== value.id) throw new Error(`Shared Proxy rule ${index + 1} ID is invalid.`);
  return normalized;
}

function parseProxy(value: unknown): S3SharedAppData['proxy'] {
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.settings)) {
    throw new Error('Shared Proxy data is invalid.');
  }
  const settings = value.settings;
  if (typeof settings.mode !== 'string' || !PROXY_MODES.has(settings.mode as ProxyMode)) {
    throw new Error('Shared Proxy mode is invalid.');
  }
  const ruleIds = new Set<string>();
  const customRules = boundedArray(settings.customRules, 'Shared Proxy rules', MAX_PROXY_RULES)
    .map(parseProxyRule);
  customRules.forEach((rule) => assertUniqueId(ruleIds, rule.id, 'Shared Proxy rules'));
  const selectedProxies = parseSelectedProxies(settings.selectedProxies);
  const subscriptionUpdatedAt = settings.subscriptionUpdatedAt === undefined
    ? undefined
    : isoTimestamp(settings.subscriptionUpdatedAt, 'Shared Proxy subscription timestamp');
  const proxyCount = settings.proxyCount === undefined ? undefined : Number(settings.proxyCount);
  if (proxyCount !== undefined && (!Number.isInteger(proxyCount) || proxyCount < 0)) {
    throw new Error('Shared Proxy count is invalid.');
  }
  if (value.subscriptionYaml !== undefined
    && (typeof value.subscriptionYaml !== 'string' || value.subscriptionYaml.length > MAX_SUBSCRIPTION_CHARACTERS)) {
    throw new Error('Shared Proxy subscription is invalid.');
  }
  return {
    schemaVersion: 1,
    settings: {
      mode: settings.mode as ProxyMode,
      ...(selectedProxies ? { selectedProxies } : {}),
      customRules,
      ...(subscriptionUpdatedAt ? { subscriptionUpdatedAt } : {}),
      ...(proxyCount !== undefined ? { proxyCount } : {}),
    },
    ...(typeof value.subscriptionYaml === 'string' ? { subscriptionYaml: value.subscriptionYaml } : {}),
  };
}

/**
 * Validates untrusted decrypted Hosts/Proxy data. Unrelated properties are
 * ignored rather than parsed, normalized, merged, or returned.
 */
export function parseS3SharedAppData(value: unknown): S3SharedAppData {
  if (!isRecord(value) || value.schemaVersion !== S3_SHARED_DATA_SCHEMA_VERSION) {
    throw new Error('Shared application data is invalid.');
  }
  return {
    schemaVersion: S3_SHARED_DATA_SCHEMA_VERSION,
    hosts: parseHosts(value.hosts),
    proxy: parseProxy(value.proxy),
  };
}

/** Builds the cloud-shareable projection and strips every device-local field. */
export function createS3SharedAppData(source: S3SharedDataSource): S3SharedAppData {
  return parseS3SharedAppData({
    schemaVersion: S3_SHARED_DATA_SCHEMA_VERSION,
    hosts: {
      schemaVersion: 1,
      items: source.hosts.map((host) => ({
        id: host.id,
        name: host.name,
        sshHost: host.sshHost,
        sshPort: host.sshPort,
        username: host.username,
        authType: host.authType,
        ...(host.forwardAgent !== undefined ? { forwardAgent: host.forwardAgent } : {}),
        ...(host.password ? { password: host.password } : {}),
        ...(host.privateKey ? { privateKey: host.privateKey } : {}),
        ...(host.passphrase ? { passphrase: host.passphrase } : {}),
        jumpHosts: host.jumpHosts.map((jumpHost) => ({ ...jumpHost })),
        forwards: host.forwards.map((forward) => ({
          id: forward.id,
          ...(forward.name ? { name: forward.name } : {}),
          localHost: forward.localHost,
          localPort: forward.localPort,
          remoteHost: forward.remoteHost,
          remotePort: forward.remotePort,
        })),
        services: host.services.map((service) => ({
          id: service.id,
          name: service.name,
          startCommand: service.startCommand,
          port: service.port,
          ...(service.forwardLocalPort !== undefined ? { forwardLocalPort: service.forwardLocalPort } : {}),
        })),
      })),
    },
    proxy: {
      schemaVersion: 1,
      settings: {
        mode: source.proxy.settings.mode,
        ...(source.proxy.settings.selectedProxies
          ? { selectedProxies: { ...source.proxy.settings.selectedProxies } }
          : {}),
        customRules: (source.proxy.settings.customRules ?? []).map((rule) => ({ ...rule })),
        ...(source.proxy.settings.subscriptionUpdatedAt
          ? { subscriptionUpdatedAt: source.proxy.settings.subscriptionUpdatedAt }
          : {}),
        ...(source.proxy.settings.proxyCount !== undefined
          ? { proxyCount: source.proxy.settings.proxyCount }
          : {}),
      },
      ...(source.proxy.subscriptionYaml !== undefined
        ? { subscriptionYaml: source.proxy.subscriptionYaml }
        : {}),
    },
  });
}

function sectionChoice<T>(
  section: 'hosts' | 'proxy',
  base: T | undefined,
  local: T,
  cloud: T,
  discardedLocalSections: Array<'hosts' | 'proxy'>,
): T {
  if (isDeepStrictEqual(local, cloud)) return cloud;
  if (base === undefined) {
    const localRecord = local as Record<string, unknown>;
    const meaningful = section === 'hosts'
      ? isRecord(localRecord) && Array.isArray(localRecord.items) && localRecord.items.length > 0
      : isRecord(localRecord)
        && (
          typeof localRecord.subscriptionYaml === 'string'
          || (isRecord(localRecord.settings)
            && (localRecord.settings.mode !== 'rule'
              || (Array.isArray(localRecord.settings.customRules) && localRecord.settings.customRules.length > 0)
              || (isRecord(localRecord.settings.selectedProxies)
                && Object.keys(localRecord.settings.selectedProxies).length > 0)))
        );
    if (meaningful) discardedLocalSections.push(section);
    return cloud;
  }
  const localChanged = !isDeepStrictEqual(local, base);
  const cloudChanged = !isDeepStrictEqual(cloud, base);
  if (!localChanged) return cloud;
  if (!cloudChanged) return local;
  discardedLocalSections.push(section);
  return cloud;
}

/** Three-way settings merge. Cloud wins true Hosts/Proxy conflicts. */
export function mergeS3SharedAppData(options: {
  base?: S3SharedAppData;
  local: S3SharedAppData;
  cloud: S3SharedAppData;
}): S3SharedDataMergeResult {
  const base = options.base ? parseS3SharedAppData(options.base) : undefined;
  const local = parseS3SharedAppData(options.local);
  const cloud = parseS3SharedAppData(options.cloud);
  const discardedLocalSections: Array<'hosts' | 'proxy'> = [];
  const data = parseS3SharedAppData({
    schemaVersion: S3_SHARED_DATA_SCHEMA_VERSION,
    hosts: sectionChoice('hosts', base?.hosts, local.hosts, cloud.hosts, discardedLocalSections),
    proxy: sectionChoice('proxy', base?.proxy, local.proxy, cloud.proxy, discardedLocalSections),
  });
  return { data, discardedLocalSections };
}

/**
 * Produces a detached Hosts/Proxy apply plan. Device-only values are overlaid
 * from the current installation and never accepted from S3.
 */
export function stageS3SharedAppDataForLocalApply(
  untrustedCloudData: unknown,
  local: {
    hosts: HostConfig[];
    proxy: { settings: ProxySettings; subscriptionYaml?: string };
  },
): S3LocalApplyStage {
  const cloud = parseS3SharedAppData(untrustedCloudData);
  const localHosts = new Map(local.hosts.map((host) => [host.id, host]));
  const hosts: HostConfig[] = cloud.hosts.items.map((sharedHost) => {
    const localHost = localHosts.get(sharedHost.id);
    const localForwards = new Map((localHost?.forwards ?? []).map((forward) => [forward.id, forward]));
    const localServices = new Map((localHost?.services ?? []).map((service) => [service.id, service]));
    return {
      ...sharedHost,
      ...(sharedHost.authType === 'privateKey' && localHost?.privateKeyPath
        ? { privateKeyPath: localHost.privateKeyPath }
        : {}),
      jumpHosts: sharedHost.jumpHosts.map((jumpHost) => ({ ...jumpHost })),
      forwards: sharedHost.forwards.map((forward) => ({
        ...forward,
        autoStart: localForwards.get(forward.id)?.autoStart === true,
      })),
      services: sharedHost.services.map((service) => {
        const localService = localServices.get(service.id);
        const keepPid = localService?.startCommand === service.startCommand
          && localService.port === service.port
          && typeof localService.pid === 'number';
        return { ...service, ...(keepPid ? { pid: localService.pid } : {}) };
      }),
    };
  });
  const localProxy = local.proxy.settings;
  const sharedProxy = cloud.proxy.settings;
  const settings: ProxySettings = {
    startOnLaunch: localProxy.startOnLaunch === true,
    mode: sharedProxy.mode,
    mixedPort: Number.isInteger(localProxy.mixedPort) && localProxy.mixedPort >= 1 && localProxy.mixedPort <= 65_535
      ? localProxy.mixedPort
      : 7_890,
    tunEnabled: localProxy.tunEnabled === true,
    systemProxyEnabled: localProxy.systemProxyEnabled === true,
    ...(sharedProxy.selectedProxies ? { selectedProxies: { ...sharedProxy.selectedProxies } } : {}),
    customRules: sharedProxy.customRules.map((rule) => ({ ...rule })),
    ...(sharedProxy.subscriptionUpdatedAt ? { subscriptionUpdatedAt: sharedProxy.subscriptionUpdatedAt } : {}),
    ...(sharedProxy.proxyCount !== undefined ? { proxyCount: sharedProxy.proxyCount } : {}),
  };
  return {
    hosts,
    proxy: {
      settings,
      ...(cloud.proxy.subscriptionYaml !== undefined ? { subscriptionYaml: cloud.proxy.subscriptionYaml } : {}),
    },
  };
}
