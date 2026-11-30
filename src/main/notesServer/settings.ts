import type { PrivateKeyVault } from '../vault/privateKeyVault';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { NotesShareCredentialProtector } from '../notes/notesShareSettingsStore';
import type { SshEndpointConfig } from '../ssh/sshChain';
import type { NotesServerSettingsDraft, NotesServerSettingsView } from '../../shared/types';

export class NotesServerSettings {
  private config?: SshEndpointConfig & { name: string; identity: string; sourceHostId?: string; privateKeyId?: string };
  private completed = false;
  instanceId?: string;

  get setupComplete(): boolean { return this.completed; }
  constructor(private readonly file: string, private readonly protector: NotesShareCredentialProtector, private readonly vault?: PrivateKeyVault) {}
  get identity(): string { return this.config?.identity ?? ''; }

  endpoint(): SshEndpointConfig {
    if (!this.config) throw new Error('Notes Server is not configured.');
    return this.vault ? this.vault.resolve(this.config) : this.config;
  }

  view(): NotesServerSettingsView {
    const config = this.config;
    return {
      sourceHostId: config?.sourceHostId,
      setupComplete: this.completed,
      configured: Boolean(config),
      name: config?.name ?? '',
      sshHost: config?.sshHost ?? '',
      sshPort: config?.sshPort ?? 22,
      privateKeyId: config?.privateKeyId,
      username: config?.username ?? '',
      authType: config?.authType ?? 'privateKey',
      hasPassword: Boolean(config?.password),
      hasPrivateKey: Boolean(config?.privateKeyId || config?.privateKey),
      hasPassphrase: Boolean(config?.passphrase),
      instanceId: this.instanceId,
    };
  }

  async load(): Promise<void> {
    let raw: any;
    try { raw = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('Notes Server settings cannot be read.');
    }
    try {
      const secret = JSON.parse(this.protector.decryptString(Buffer.from(raw.encrypted, 'base64')));
      this.completed = secret.setupComplete === true
        || (secret.setupComplete === undefined && secret.enabled === true && Boolean(secret.instanceId));
      this.config = secret.config;
      this.instanceId = secret.instanceId;
    } catch { throw new Error('Notes Server credentials cannot be decrypted.'); }
    if (this.vault && this.config) {
      this.config = await this.vault.migrate(this.config);
      await this.persist(this.config, this.instanceId);
    }
  }

  async save(input: NotesServerSettingsDraft): Promise<void> {
    if (this.completed && (!input || input.sshHost !== this.config?.sshHost
      || input.sshPort !== this.config?.sshPort || input.username !== this.config?.username)) {
      throw new Error('The active Notes Server connection cannot be replaced.');
    }
    if (!input || typeof input !== 'object' || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200
      || typeof input.sshHost !== 'string' || !input.sshHost.trim() || /[\s\0]/.test(input.sshHost) || input.sshHost.length > 253
      || typeof input.username !== 'string' || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(input.username)
      || !Number.isInteger(input.sshPort) || input.sshPort < 1 || input.sshPort > 65535
      || !['password', 'privateKey'].includes(input.authType)) throw new Error('Invalid Notes Server connection.');
    for (const field of ['password', 'privateKey', 'passphrase'] as const) {
      if (input[field] !== undefined && (typeof input[field] !== 'string' || input[field]!.length > 65536)) {
        throw new Error('Invalid authentication value.');
      }
    }
    const previous = this.config;
    const same = previous?.sshHost === input.sshHost && previous?.sshPort === input.sshPort && previous?.username === input.username;
    let config = {
      sourceHostId: input.sourceHostId,
      privateKeyId: input.privateKeyId,
      name: input.name.trim(),
      sshHost: input.sshHost.trim(),
      sshPort: input.sshPort,
      username: input.username,
      authType: input.authType,
      password: input.password || (same ? previous?.password : undefined),
      privateKey: input.privateKey || (same ? previous?.privateKey : undefined),
      passphrase: input.passphrase || (same ? previous?.passphrase : undefined),
      identity: same ? previous!.identity : randomUUID(),
    };
    if (config.privateKeyId) {
      if (!this.vault) throw new Error('Vault is unavailable.');
      this.vault.resolve(config);
    }
    if (this.vault) config = await this.vault.migrate(config);
    if (config.authType === 'password' ? !config.password : !config.privateKey && !config.privateKeyId) {
      throw new Error('Authentication is required.');
    }
    await this.persist(config, same ? this.instanceId : undefined);
    this.config = config;
    if (!same) {
      this.instanceId = undefined;
      this.completed = false;
    }
  }

  async completeSetup(instanceId: string): Promise<void> {
    if (typeof instanceId !== 'string' || !instanceId) throw new Error('The Notes Server identity is invalid.');
    await this.persist(this.config, instanceId, true);
    this.instanceId = instanceId;
    this.completed = true;
  }

  private async persist(config: typeof this.config, instanceId = this.instanceId, completed = this.completed): Promise<void> {
    if (!this.protector.isEncryptionAvailable() || this.protector.getSelectedStorageBackend?.() === 'basic_text') {
      throw new Error('Secure credential storage is unavailable.');
    }
    const encrypted = this.protector.encryptString(JSON.stringify({ config, instanceId, setupComplete: completed })).toString('base64');
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify({ version: 1, encrypted }), { mode: 0o600 });
    await fs.rename(temp, this.file);
  }
}
