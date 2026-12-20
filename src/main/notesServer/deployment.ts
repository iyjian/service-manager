import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { NotesServerConnection, quote } from './connection';
import { NotesServerSettings } from './settings';
import type { RuntimeLogWriter } from '../core/runtimeLog';

type Source = 'startup' | 'settings' | 'vault' | 'notes';
function failureReason(error: unknown): string {
  const { code, message, upgradeRequired } = (error ?? {}) as { code?: string; message?: string; upgradeRequired?: boolean };
  if (upgradeRequired) return 'upgrade-required';
  if (code && ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EACCES'].includes(code)) return code;
  if (message === 'A Notes Server operation is already running.') return 'busy';
  if (message === 'Notes Server upgrade verification failed.') return 'verification';
  if (message === 'Unsupported Notes Server protocol.') return 'protocol';
  if (message === 'Invalid Notes Server configuration.') return 'configuration';
  if (/timed? ?out/i.test(String(message))) return 'timeout';
  if (/cancel|abort/i.test(String(message))) return 'cancelled';
  if (/authentication/i.test(String(message))) return 'authentication';
  return 'operation-failed';
}

export interface ServerHealth { protocol: number; version: string; instanceId: string; revision: number; notesSchema?: number; vaultSchema?: number; }
function olderVersion(remote: string, local: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(remote) || !/^\d+\.\d+\.\d+$/.test(local)) return false;
  const left = remote.split('.').map(Number), right = local.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] < right[index];
  return false;
}
export class NotesServerDeployment {
  readonly unit: string;
  readonly directoryName: string;
  private controller?: AbortController;
  private apiController?: AbortController;
  private apiConnection?: Promise<{ connection: NotesServerConnection; port: number; token: string }>;
  private apiIdleTimer?: ReturnType<typeof setTimeout>;
  private apiIdentity?: string;
  private upgradeAttempted = false;
  private cancellation = 0;
  private healthQueue: Promise<void> = Promise.resolve();
  private active?: { operation: string; source: Source; id: number };
  private sequence = 0;

  private log(event: string, context: Record<string, unknown>): void {
    void this.writer?.record('notes-server', event, context, context.reason ? 'error' : 'info').catch(() => undefined);
  }

  private checkAvailable(operation: string, source: Source): void {
    if (!this.controller) return;
    this.log('blocked', { operation, source, reason: 'busy', activeOperation: this.active?.operation,
      activeSource: this.active?.source, activeId: this.active?.id });
    throw new Error('A Notes Server operation is already running.');
  }

  private async trace<T>(operation: string, source: Source, work: (id: number) => Promise<T>): Promise<T> {
    const context = { operation, source, id: ++this.sequence };
    const start = Date.now();
    this.log('started', context);
    try {
      const result = await work(context.id);
      this.log('completed', { ...context, durationMs: Date.now() - start });
      return result;
    } catch (error) {
      this.log('failed', { ...context, durationMs: Date.now() - start, reason: failureReason(error) });
      throw error;
    }
  }

  constructor(readonly settings: NotesServerSettings, private readonly bundle: string, private readonly version: string, development: boolean,
    private readonly writer?: Pick<RuntimeLogWriter, 'record'>) {
    this.directoryName = development ? 'service-manager-dev-notes' : 'service-manager-notes';
    this.unit = `${this.directoryName}.service`;
  }
  cancel(): void { this.cancellation++; this.controller?.abort(); this.closeApi(); }
  private closeApi(): void {
    clearTimeout(this.apiIdleTimer); this.apiIdleTimer = undefined;
    this.apiController?.abort(); this.apiController = undefined; this.apiConnection = undefined;
    this.apiIdentity = undefined;
  }
  async session<T>(work: (connection: NotesServerConnection, base: string) => Promise<T>,
    operation = 'session', source: Source = 'settings'): Promise<T> {
    this.checkAvailable(operation, source);
    return this.trace(operation, source, async id => {
      this.active = { operation, source, id };
      try { return await this.runSession(work); }
      finally { if (this.active?.id === id) this.active = undefined; }
    });
  }
  private async runSession<T>(work: (connection: NotesServerConnection, base: string) => Promise<T>): Promise<T> {
    this.closeApi();
    const controller = new AbortController(); this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 300_000); let connection: NotesServerConnection | undefined;
    try {
      connection = await NotesServerConnection.open(this.settings.endpoint(), controller.signal);
      const home = await connection.exec('printf %s "$HOME"');
      if (!home.startsWith('/') || /[\r\n\0%]/.test(home)) throw new Error('Unsupported server home directory.');
      return await work(connection, `${home}/.local/share/${this.directoryName}`);
    } finally { clearTimeout(timeout); connection?.close(); if (this.controller === controller) this.controller = undefined; }
  }
  async config(connection: NotesServerConnection, base: string): Promise<{ port: number; token: string }> {
    const raw = JSON.parse((await connection.read(`${base}/server.json`)).toString('utf8'));
    if (!raw || !Number.isInteger(raw.port) || raw.port < 1024 || raw.port > 65535 || !/^[a-f0-9]{64}$/.test(raw.token)) throw new Error('Invalid Notes Server configuration.');
    return { port: raw.port, token: raw.token };
  }
  async api<T>(route: string, payload?: unknown, binary = false,
    source: Source = route.startsWith('/v1/vault') ? 'vault' : 'notes'): Promise<T> {
    this.checkAvailable(route === '/v1/health' ? 'health' : 'api', source);
    if (this.apiIdentity !== this.settings.identity) this.closeApi();
    clearTimeout(this.apiIdleTimer);
    if (!this.apiConnection) {
      this.apiIdentity = this.settings.identity;
      const controller = new AbortController(); this.apiController = controller;
      this.apiConnection = this.trace('connect', source, async () => {
        const timeout = setTimeout(() => controller.abort(), 30_000);
        let connection: NotesServerConnection | undefined;
        try {
          connection = await NotesServerConnection.open(this.settings.endpoint(), controller.signal);
          const home = await connection.exec('printf %s "$HOME"');
          if (!home.startsWith('/') || /[\r\n\0%]/.test(home)) throw new Error('Unsupported server home directory.');
          const config = await this.config(connection, `${home}/.local/share/${this.directoryName}`);
          return { connection, ...config };
        } catch (error) { connection?.close(); throw error; }
        finally { clearTimeout(timeout); }
      });
    }
    const pending = this.apiConnection;
    const started = Date.now();
    try {
      const { connection, port, token } = await pending;
      if (this.apiConnection !== pending) throw new Error('Operation cancelled.');
      if (!connection.usable) {
        this.closeApi();
        throw new Error('Notes server is disconnected.');
      }
      return await connection.api<T>(port, token, route, payload, binary);
    } catch (error) {
      if (route !== '/v1/health') this.log('failed', { operation: 'api', source, durationMs: Date.now() - started, reason: failureReason(error) });
      if (this.apiConnection === pending) this.closeApi();
      throw error;
    } finally {
      if (this.apiConnection === pending) {
        clearTimeout(this.apiIdleTimer);
        this.apiIdleTimer = setTimeout(() => this.closeApi(), 60_000);
        this.apiIdleTimer.unref();
      }
    }
  }
  async health(requiredVaultSchema = 0, forceUpgrade = false,
    source: Source = requiredVaultSchema ? 'vault' : forceUpgrade ? 'settings' : 'notes'): Promise<ServerHealth> {
    // Vault and Notes share the SSH session. Recheck after any in-flight upgrade.
    const identity = this.settings.identity;
    const generation = this.cancellation;
    const result = this.healthQueue.then(() => {
      if (generation !== this.cancellation || identity !== this.settings.identity) throw new Error('Operation cancelled.');
      return this.trace('health', source, id => this.checkHealth(requiredVaultSchema, forceUpgrade, source, id));
    });
    this.healthQueue = result.then(() => undefined, () => undefined);
    return result;
  }
  private async checkHealth(requiredVaultSchema: number, forceUpgrade: boolean, source: Source, id: number): Promise<ServerHealth> {
    let health = await this.api<ServerHealth>('/v1/health', undefined, false, source);
    if (typeof health.version !== 'string' || [health.notesSchema, health.vaultSchema].some(
      schema => schema !== undefined && (!Number.isSafeInteger(schema) || schema < 0)
    ) || health.protocol !== 1 || typeof health.instanceId !== 'string' || !Number.isSafeInteger(health.revision)) throw new Error('Unsupported Notes Server protocol.');
    const owned = this.settings.setupComplete && this.settings.instanceId === health.instanceId;
    // Legacy health responses predate notesSchema. 0.3.104 introduced semantic writes.
    const needsNotes = (): boolean => health.notesSchema === undefined
      ? olderVersion(health.version, '0.3.104')
      : health.notesSchema < 2;
    const outdated = (): boolean => needsNotes() || (health.vaultSchema ?? 0) < requiredVaultSchema;
    const canDeploy = olderVersion(health.version, this.version)
      || (health.version === this.version && /^\d+\.\d+\.\d+$/.test(this.version));
    this.log('version', { id, source, localVersion: this.version, owned, outdated: outdated(),
      remoteVersion: typeof health.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(health.version) ? health.version : 'unknown' });
    if (owned && canDeploy && outdated() && (forceUpgrade || !this.upgradeAttempted)) {
      this.upgradeAttempted = true;
      await this.deploy(source);
      const updated = await this.api<ServerHealth>('/v1/health', undefined, false, source);
      if (updated.protocol !== 1 || (updated.vaultSchema !== undefined && !Number.isSafeInteger(updated.vaultSchema))
        || !Number.isSafeInteger(updated.notesSchema) || updated.notesSchema! < 2
        || updated.instanceId !== health.instanceId
        || !Number.isSafeInteger(updated.revision) || updated.revision < health.revision || updated.version !== this.version) {
        throw new Error('Notes Server upgrade verification failed.');
      }
      health = updated;
    }
    if (owned && outdated()) {
      const message = needsNotes()
        ? 'Notes Server upgrade required. Deploy the current version in Settings → Notes.'
        : 'The remote Vault format is outdated. Deploy the current Notes Server in Settings, then retry.';
      throw Object.assign(new Error(message), { upgradeRequired: true });
    }
    if (requiredVaultSchema > 0 && (!Number.isSafeInteger(health.vaultSchema) || health.vaultSchema! < requiredVaultSchema)) {
      throw new Error('The remote Vault format is outdated. Deploy the current Notes Server in Settings, then retry.');
    }
    return health;
  }
  async test(): Promise<string> {
    return this.session(async (c, base) => {
      const info = await this.preflight(c, base); return `Connection ready: Linux ${info}. systemd and lingering are available.`;
    }, 'test');
  }
  private async preflight(c: NotesServerConnection, base: string): Promise<'x64' | 'arm64'> {
    const platform = await c.exec('uname -s'); if (platform !== 'Linux') throw new Error('Notes Server requires Linux.');
    const machine = await c.exec('uname -m'); const arch = machine === 'x86_64' ? 'x64' : machine === 'aarch64' ? 'arm64' : undefined;
    if (!arch) throw new Error('Supported architectures: Linux x64 and ARM64.');
    await c.exec('command -v systemctl >/dev/null && command -v tar >/dev/null && command -v sha256sum >/dev/null && getconf GNU_LIBC_VERSION >/dev/null');
    await c.exec('systemctl --user show-environment >/dev/null');
    const linger = await c.exec('loginctl show-user "$USER" -p Linger --value');
    if (linger !== 'yes') throw new Error('Enable user lingering first: sudo loginctl enable-linger <username>.');
    const free = Number(await c.exec('df -Pk "$HOME" | awk \'END {print $4}\''));
    if (!Number.isFinite(free) || free < 512 * 1024) throw new Error('At least 512 MiB of free disk space is required.');
    return arch;
  }
  async control(action: 'start' | 'stop' | 'restart' | 'logs'): Promise<string> {
    return this.session(async (c) => {
      if (action === 'logs') return c.exec(`journalctl --user -u ${quote(this.unit)} --no-pager -n 100 -o cat`);
      await c.exec(`systemctl --user ${action} ${quote(this.unit)}`); return `Notes Server ${action} completed.`;
    }, action);
  }
  private async restoreUpgrade(c: NotesServerConnection, base: string): Promise<void> {
    const exists = await c.exec(`if test -f ${quote(`${base}/upgrade-recovery.json`)}; then printf yes; fi`);
    if (exists !== 'yes') return;
    const recovery = JSON.parse((await c.read(`${base}/upgrade-recovery.json`)).toString());
    if (typeof recovery.previous !== 'string' || !recovery.previous.startsWith(`${base}/releases/`)
      || typeof recovery.backup !== 'string' || !recovery.backup.startsWith(`${base}/data/backups/`)
      || typeof recovery.config !== 'string' || typeof recovery.unit !== 'string') throw new Error('Invalid upgrade recovery journal.');
    const unitPath = `${base.split('/.local/share/')[0]}/.config/systemd/user/${this.unit}`;
    await c.exec(`systemctl --user stop ${quote(this.unit)}`);
    // Schema-compatible releases retain all commits made since the upgrade backup.
    if (recovery.preserveDatabase !== true) {
      await c.exec(`cp -- ${quote(recovery.backup)} ${quote(`${base}/data/notes.sqlite3`)} && rm -f -- ${quote(`${base}/data/notes.sqlite3-wal`)} ${quote(`${base}/data/notes.sqlite3-shm`)}`);
    }
    await c.exec(`ln -sfn -- ${quote(recovery.previous)} ${quote(`${base}/current`)}`);
    await c.write(`${base}/server.json`, Buffer.from(recovery.config)); await c.write(unitPath, Buffer.from(recovery.unit));
    await c.exec(`systemctl --user daemon-reload && systemctl --user start ${quote(this.unit)} && rm -- ${quote(`${base}/upgrade-recovery.json`)}`);
  }
  async deploy(source: Source = 'settings'): Promise<string> {
    let upgradeStarted = false;
    return this.session(async (c, base) => {
      await this.restoreUpgrade(c, base);
      const arch = await this.preflight(c, base);
      const release = `${base}/releases/${this.version}-${randomUUID()}`;
      const unitDirectory = `${base.split('/.local/share/')[0]}/.config/systemd/user`;
      await c.exec(`mkdir -p -- ${quote(release)} ${quote(`${base}/data`)} ${quote(unitDirectory)} && chmod 700 -- ${quote(base)} ${quote(`${base}/data`)}`);
      const existing = await c.exec(`if test -f ${quote(`${base}/server.json`)}; then printf yes; fi`);
      let previous = ''; let savedBackup = ''; let configuration: any;
      let previousHealth: ServerHealth | undefined;
      if (existing === 'yes') {
        configuration = JSON.parse((await c.read(`${base}/server.json`)).toString());
        const validated = await this.config(c, base);
        previousHealth = await c.api<ServerHealth>(validated.port, validated.token, '/v1/health');
        if (previousHealth.protocol !== 1 || (this.settings.instanceId && previousHealth.instanceId !== this.settings.instanceId)) {
          throw new Error('The server database identity or protocol changed.');
        }
        // Refuse to upgrade an unhealthy server: the existing database must first be backed up consistently.
        const result = await c.api<{ name: string }>(validated.port, validated.token, '/v1/backups', {});
        if (!/^upgrade-[\dTZ-]+\.sqlite3$/.test(result.name)) throw new Error('Invalid backup response.');
        savedBackup = `${base}/data/backups/${result.name}`;
        previous = await c.exec(`readlink ${quote(`${base}/current`)}`);
      } else configuration = { port: this.directoryName.includes('-dev-') ? 47832 : 47831, token: randomBytes(32).toString('hex'), directory: `${base}/data`, version: this.version };
      const runtimeDirectory = path.join(this.bundle, 'notes-runtime');
      const manifest = JSON.parse(await fs.readFile(path.join(runtimeDirectory, 'manifest.json'), 'utf8'));
      const archive = await fs.readFile(path.join(runtimeDirectory, `linux-${arch}.tar.gz`));
      await c.write(`${release}/runtime.tar.gz`, archive);
      await c.exec(`printf '%s  %s\n' ${quote(manifest.hashes[`linux-${arch}`])} ${quote(`${release}/runtime.tar.gz`)} | sha256sum -c - >/dev/null && mkdir ${quote(`${release}/runtime`)} && tar -xzf ${quote(`${release}/runtime.tar.gz`)} -C ${quote(`${release}/runtime`)} --strip-components=1 && rm -- ${quote(`${release}/runtime.tar.gz`)}`);
      await c.exec(`${quote(`${release}/runtime/bin/node`)} -e 'require("node:sqlite"); process.exit(Number(process.versions.node.split(".")[0]) === 24 ? 0 : 1)'`);
      await c.uploadDirectory(path.join(this.bundle, 'notes-server'), `${release}/app`);
      const oldConfig = JSON.stringify(configuration); configuration.version = this.version;
      const unit = `[Unit]\nDescription=Service Manager Notes\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${JSON.stringify(`${base}/current/runtime/bin/node`)} ${JSON.stringify(`${base}/current/app/notes-server/server.js`)} ${JSON.stringify(`${base}/server.json`)}\nRestart=on-failure\nRestartSec=3\nUMask=0077\nNoNewPrivileges=true\nPrivateTmp=true\n\n[Install]\nWantedBy=default.target\n`;
      const unitPath = `${unitDirectory}/${this.unit}`;
      const previousUnit = existing === 'yes' ? await c.read(unitPath) : undefined;
      if (existing === 'yes' && previousUnit) {
        await c.write(`${base}/upgrade-recovery.json`, Buffer.from(JSON.stringify({ previous, backup: savedBackup, config: oldConfig, unit: previousUnit.toString('utf8'), preserveDatabase: true })));
        upgradeStarted = true;
      }
      try {
        if (existing === 'yes') await c.exec(`systemctl --user stop ${quote(this.unit)}`);
        await c.write(`${base}/server.json`, Buffer.from(JSON.stringify(configuration)));
        await c.write(unitPath, Buffer.from(unit));
        await c.exec(`ln -sfn -- ${quote(release)} ${quote(`${base}/current`)} && systemctl --user daemon-reload && systemctl --user enable --now ${quote(this.unit)}`);
        let healthy = false;
        for (let attempt = 0; attempt < 15; attempt++) {
          if (c.signal.aborted) throw new Error('Deployment cancelled.');
          try {
            const health = await c.api<ServerHealth>(configuration.port, configuration.token, '/v1/health');
            if (health.protocol === 1 && health.version === this.version
              && (!previousHealth || (health.instanceId === previousHealth.instanceId && health.revision >= previousHealth.revision))) {
              healthy = true; break;
            }
          } catch { /* bounded startup retry */ }
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (!healthy) throw new Error('Notes Server did not become healthy.');
      } catch (error) {
        if (upgradeStarted && !c.signal.aborted) {
          await this.restoreUpgrade(c, base); upgradeStarted = false;
        }
        throw error;
      }
      if (upgradeStarted) {
        await c.exec(`rm -- ${quote(`${base}/upgrade-recovery.json`)}`); upgradeStarted = false;
      }
      return `Notes Server ${this.version} deployed and running (${arch}).`;
    }, 'deploy', source).catch(async error => {
      if (upgradeStarted) {
        try { await this.session((c, base) => this.restoreUpgrade(c, base), 'restore', source); }
        catch { throw new Error('Upgrade interrupted. Recovery is recorded on the server; reconnect and Deploy again to restore the previous version.'); }
      }
      throw error;
    });
  }
}
