# Notes Server

Notes use one Linux server as the authoritative workspace. The desktop keeps only a disposable read cache, durable editor drafts, and unacknowledged write requests. There is no local-first Notes database, whole-database S3 synchronization, local-to-server migration, or switch back to local storage. Images, attachments, and published shares continue to use S3.

Legacy local Notes files and legacy cloud Notes database objects are not read, imported, updated, or deleted by the application. Any required historical recovery must be performed outside the current Notes workflow before setup.

## Configure and deploy

Notes Server setup is required before opening application panels. In the startup form, select an existing direct SSH Host or choose **Add New Host…**, then select **Save, Deploy & Connect**. The same encrypted, device-local configuration is available under **Settings → Notes** before setup. After setup, Settings shows the current Server Host and a Restart action; the active connection cannot be replaced.

Existing Vault keys can be selected during first-run setup, before any application panel has been opened. **Add Private Key** opens the shared Vault form with paste/import and an optional passphrase. Stored credentials are never returned to the renderer. Saved credentials use Electron secure storage and are excluded from configuration exports and S3 synchronization. Linux clients require a functioning secure keyring; plaintext credential fallback is not supported.

The target must have Linux x64 or ARM64 with glibc compatible with Node.js 24, systemd user services, `tar`, `sha256sum`, and at least 512 MiB free. Enable lingering for the SSH account with `sudo loginctl enable-linger <username>` if preflight requests it. The application does not elevate privileges or install system packages. The server does not require an existing Node.js installation or outbound Internet access.

The desktop bundles official Node.js v24.21.0 Linux runtimes and the server program. The build verifies pinned archive SHA-256 hashes; SSH upload is verified again on the target. The runtime compatibility check executes the bundled Node binary and loads its SQLite module before activation.

Production uses `~/.local/share/service-manager-notes` and `service-manager-notes.service`; development uses `~/.local/share/service-manager-dev-notes` and `service-manager-dev-notes.service`. The API binds only to `127.0.0.1` (production port 47831; development 47832). The desktop uses a direct `ssh2` channel plus a random API token. No system SSH binary, SSH agent, or public HTTP port is needed.

**Start**, **Stop**, **Restart**, **Logs**, and **Cancel operation** manage the service. Closing the desktop does not stop it. Updates install a new version directory, take a consistent SQLite backup, switch the active symlink, and check health. Failed schema-compatible upgrades restore the previous program, unit, and config while retaining the current database. Interrupted upgrades record a private recovery journal; the next deployment recovers it before proceeding.

Desktop updates reuse compatible servers. Protocol 1 requires Notes schema 2 or later for semantic writes. For legacy health responses without notesSchema, release 0.3.104 is the first compatible stable version. Vault also requires vaultSchema 3. Startup and Vault checks run sequentially and only deploy for missing capabilities. The saved database identity must match, and the new server must preserve its identity and revision. A newer server is never downgraded. Automatic upgrades are attempted at most once per desktop launch.

## Reads and writes

After the first successful workspace load, searches, Note reads, and tree expansion use the isolated desktop cache without opening an SSH connection. The five-second/focus poll refreshes remote revisions. Reads serialize with cache updates so they cannot expose a partially applied workspace.

Create, update, move, delete, and draft recovery send their operation directly to semantic server endpoints. A successful response contains the changed Notes, deletion records, and tree when needed; the client applies only those changes to its cache instead of comparing or replacing the complete workspace. The server writes only the affected Note, tombstone, tree, and revision rows. The generic `/v1/transactions` endpoint remains only for the final atomic Trilium import.

Every write requires a unique `requestId` and the current workspace `expectedRevision`. Updates also carry the editor's complete `expectedNote`; deletion carries the confirmed subtree IDs. The server validates and commits each operation atomically. A repeated request ID returns its recorded revision, replay marker, and saved semantic result instead of applying the operation twice; the client then reconciles the authoritative workspace and any matching drafts. If the original caller disappeared after a lost acknowledgment, a small completed-operation record retains the result until a matching retry consumes it, including across polling and restarts. Records from before semantic-result persistence fail closed for manual review rather than guessing an identity.

API calls reuse a main-process SSH connection and server configuration, with cancellation, request timeouts, and a 60-second idle close. SSH commands, SFTP transfers, and API requests reject on cancellation, connection loss, or timeout. Restart and Stop cancel active network requests before waiting for queued Notes operations. If the queue does not drain within 15 seconds, the action reports an error without skipping unfinished writes.

## Drafts, conflicts, and recovery

When disconnected, cached Notes remain readable and edits are saved locally as durable drafts. Creating, moving, and deleting Notes require a connection. The editor displays **Draft saved locally** instead of claiming a server save. Drafts survive quit/restart and are isolated by connection and server identity. A replaced server database requires an explicit reconnect; drafts are never applied to another identity.

Before a write, the client durably stores its request. If the server commits but the acknowledgment is lost, the next connection replays the same request ID without duplicating the mutation. A definite 400/404/409/413 rejection means the server did not commit that request: the client installs the authoritative workspace and retires the pending request. Text remains in `drafts.json`; structural operations report the conflict and can be reviewed and retried against the latest workspace. Unconfirmed requests are tracked separately from drafts, and quitting reports retained work instead of claiming a server save.

**Recover Drafts as Notes** retries unchanged bases and saves conflicts as separate `… (Conflict)` Notes, preserving both versions, including drafts whose original Note was deleted. Automatic save acknowledgments preserve selection, undo history, focus, and scroll position. Refreshes that overlap local edits are deferred.

The service makes consistent daily SQLite backups and retains the newest seven daily files. Upgrade backups are separate. **Download Backup** creates and downloads a SQLite backup of the server database. Backup files contain private Note content and should be stored privately. To restore manually, stop the user service, retain the current database, copy the selected backup to `data/notes.sqlite3`, remove stale WAL/SHM files only while stopped, and restart the service. Client identity and revision checks protect stale clients; reopen the workspace and resolve retained drafts after a restore.

## Schema v2 migration and storage

Schema v2 stores Notes, tombstones, tree nodes, workspace metadata, and request results in separate tables with stable positions. It replaces the schema-v1 single workspace JSON row. On the first startup of the new server, the server creates an upgrade backup, validates the legacy workspace, migrates all records in one transaction, verifies the complete result, and then removes the old table. The existing instance ID, revision, hierarchy, and request results are preserved. A failed migration leaves the original database intact and can be retried after repair. Reopening an already migrated database performs no second migration.

After migration, normal semantic writes update only affected records and preserve logical Note order across restarts. Full workspace reads remain available for initial connection and recovery, but they are not used as the normal per-Note write format. Rolling back to a pre-v2 server requires restoring the upgrade backup created before migration.

## S3 settings, assets, and sharing

S3 application-data synchronization covers only Hosts and Proxy settings. It never reads or writes a Notes database. Note images and attachments remain private, encrypted, immutable S3 objects. Share snapshots and their copied assets are also managed separately from the Notes Server database and its backups.

The share expiry selector supports **Never expires** alongside 24-hour, 3-day, and 7-day signed links. Permanent pages and copied assets use unsigned object URLs under the bucket's `notes/public/` prefix. Share manifests and source snapshots remain under the private `service-manager/v4/shares/` prefix.

Publishing a permanent share reads the bucket policy and adds an anonymous `s3:GetObject` grant scoped to `arn:aws:s3:::<bucket>/notes/public/*`, preserving existing statements. It does not grant anonymous listing or writes. The configured credentials need `s3:GetBucketPolicy` and `s3:PutBucketPolicy` in addition to object permissions. Public-access restrictions must permit this policy; policy errors fail sharing without falling back to a signed link. Reserve the public prefix for public content.

Deleting a share removes its public and private objects. Changing a share back to a timed expiry removes its public copies. The prefix policy remains for other permanent shares. Copies already downloaded by recipients cannot be revoked.

Failed S3 requests write bounded, credential-free diagnostic entries to device-local `<userData>/logs/runtime.jsonl`. Logging is best effort, and neither log file is uploaded.

Filter the same file by `scope: notes-server` for connection, health, version and deployment events. Match start and end timestamps using the operation ID within one app run. A blocked request includes the active operation, source and ID. Failures use categories instead of raw error text. Request paths, credentials and note contents are excluded.

## Development and verification

Use Node.js 24 LTS for development. `pnpm build` compiles the independent CommonJS server and prepares verified Linux runtimes, cached under `node_modules/.cache/notes-runtime`. The first build needs access to nodejs.org; subsequent builds reuse verified cache entries. No additional npm dependencies are required.

`pnpm test` runs the Electron application tests and `test:notes-server` under Node.js 24. `better-sqlite3` is a native dependency; the shell Node ABI can differ from Electron's ABI. Use `scripts/run-electron-tests.cjs` for focused main-process tests after the normal Electron preparation step.

The API is versioned at `/v1`, requires Bearer authentication, and has bounded request sizes and timeouts. Endpoints include health, workspace, search, semantic Note operations, deletion preview, Trilium transactions, Vault, and backups. Schema-v1 server databases are migrated automatically as described above; request IDs, hierarchy, and backups remain compatible. Future schema-changing deployments must explicitly provide migration and rollback behavior.
