# Changelog

## [0.3.116] - 2026-12-23

### Fixed

- Restored error reporting for the desktop application after the Sentry project was recreated.

All notable changes to Service Manager are documented in this file. The newest releases are listed first.

## [0.3.114] - 2026-12-23

### Added
- Notes rich text now supports editable Excalidraw drawings from the `/excalidraw` command, including double-click editing and library installation.

### Fixed
- Improved drawing and library loading safety, cancellation, and image re-edit behavior.
- Restored Excalidraw's native toolbar, help hint, library sidebar, and canvas drag interactions in Notes.

## [0.3.113] - 2026-12-21

### Added
- Click a SELECT result column to sort on the server before the row limit, reverse the order, or restore the original query.
- Hover over Services in Hosts to see systemd commands for user status and service listings.
- Direct MySQL connections can run scripts and selected statements in one session, including stored procedures with DELIMITER.

## [0.3.112] - 2026-12-20

### Added
- Local logs now show Notes Server connection and upgrade progress and identify which operation blocked a request.

## [0.3.110] - 2026-12-20

### Fixed
- Desktop updates now reuse compatible Notes Servers. Startup and Vault checks wait for each other to avoid conflicting upgrades.

## [0.3.109] - 2026-12-20

### Added
- Notes now previews Markdown as you type and reveals syntax when you edit a formatted passage. GitHub alerts appear as colored callouts.

### Fixed
- Linked badges no longer show stray Markdown, and remote image placeholders stay within the page when exported.

## [0.3.108] - 2026-12-19

### Changed

- SQL Favorites now has a darker background and a full-height divider separating it from the login form. The form no longer repeats the selected environment.
- SQL Favorites lists Development first and selects it when the login page opens.
- Kubernetes now centers connection progress and failures in larger text. The ellipsis blinks only while connecting or retrying.

### Fixed

- Kubernetes now shows the selected context immediately and reports API unavailability during retries.
- Clicking a red power button now stops a failed service or tunnel and cancels pending tunnel retries.
- Refreshing SQL tables and views now shows progress and completion feedback while keeping the current filter.
- Restored table and view name completion for direct MySQL connections, including after refreshing the object list.

## [0.3.107] - 2026-12-19

### Changed

- Spell checking in Notes is off by default, including after upgrades. Enable it for Markdown and rich text in Settings > Notes.

### Fixed

- Text selections remain visible on the active line in service start commands, code notes and SQL JSON values.

### Added
- Double-click a SQL favorite to sign in or connect directly.
- MySQL restores open query tabs, unsaved edits and the selected tab when you reconnect. Drafts are encrypted locally for each connection and database.
- Favorites stays visible alongside the Production and Development sign-in forms so you can switch connections directly.
- Returning to Production or Development restores the saved username and shows a masked password. MySQL favorites also remember updated passwords after successful sign-in.
- Choosing Production or Development from Favorites now waits for Sign in. Switching connections from the query workspace tries to sign in automatically. MySQL favorites save passwords with device encryption.
- SQL now combines Production, Development and MySQL favorites in one connection picker. Browse tables and views on the left, review results below the editor and open saved queries on the right.
- Connect over TCP/IP, a local socket or SSH and save direct MySQL queries encrypted on this device.

## [0.3.106] - 2026-12-07

### Fixed
- Fixed private key selection and import in first-run Notes Server setup failing with “Unknown Vault window,” preventing the connection from being saved.

## [0.3.105] - 2026-12-01

### Changed
- Notes Server upgrades are now mandatory: a configured server is upgraded automatically at startup, and Notes stays locked with a clear error until the bundled version is deployed. Servers already on the current version skip the upgrade.

### Fixed
- Notes Server deployment and upgrades no longer fail on unstable SSH connections when a large upload finishes transferring but its completion signal is lost.

## [0.3.104] - 2026-11-30

### Changed
- Notes Server now automatically backs up and migrates existing databases to a normalized schema on startup. Failed migrations leave the original database intact for repair and retry.
- Note and tree writes now update only affected records on the server and in the desktop cache, avoiding full-workspace serialization and replacement during ordinary CRUD operations.

## [0.3.103] - 2026-11-30

### Fixed
- Fixed Note creation incorrectly reporting failure after the server had committed the Note when result metadata was missing; the committed Note change now confirms its identity.

## [0.3.102] - 2026-11-28

### Changed
- Notes Server is now the sole Notes data source. Removed legacy local-database migration and whole-database S3 synchronization; legacy local files and cloud database objects are no longer read or imported.
- Notes writes now use direct server operations with cached reads, durable offline drafts, conflict recovery, and interrupted-write replay. S3 synchronization now covers only Hosts and Proxy settings; Note images, attachments, and shares remain unchanged.

## [0.3.101] - 2026-11-28

### Fixed
- Fixed Note table action icons disappearing while moving the pointer from a cell toward an icon.

## [0.3.100] - 2026-10-25

### Fixed
- Fixed Notes connection and Restart operations getting stuck after interrupted SSH connections; timed-out operations now report an error and can be retried while preserving local drafts.

## [0.3.99] - 2026-10-17

### Fixed
- Fixed saved SQL query ordering changing after opening a query; refreshes and edits now use consistent name ordering across app languages.

## [0.3.97] - 2026-10-16

### Changed
- Vault search now also matches account Notes, alongside usernames, website URLs, and SSH key names.
- New Notes now show progress while waiting for uploads, saving changes, and creating the note, with duplicate creation prevented across all entry points.
- Simplified Vault navigation to Logins and SSH Keys, moved add actions before Refresh, and removed numbered account headings. Account details now scroll independently while the title and actions stay visible.

## [0.3.96] - 2026-10-06

### Added
- Redesigned Login details with larger, darker labels, aligned value columns, icon copy controls, and inline password visibility that resets when leaving the window or after 30 seconds.
- Login editing now pre-fills saved passwords with an eye toggle; clearing a password explicitly removes it.
- Added a delete button to each website Login with confirmation before removing all its accounts and notes.
- Vault groups website credentials by login URL, with multiple accounts and individual notes, password generation, and protected copy/show actions.
- Added Chrome password CSV import with selectable previews, duplicate detection, and conflict protection.
- Simplified Vault navigation with category-level Add Login/Add SSH Key actions and a single status line.
- Vault automatically migrates existing SSH keys to the configured Notes Server database on startup, with encrypted storage, local recovery backups and conflict protection.

### Fixed
- Fixed lingering text selections when switching Vault entries, made the active row clearer, placed username and password on separate rows with their corresponding actions inline, and automatically selected the first item when switching categories.
- Fixed Chrome imports failing against an older remote Vault format; the app now upgrades compatible servers automatically and shows visible import progress and errors.

## [0.3.95] - 2026-10-03

### Fixed
- Added local diagnostics for failed cloud synchronization, including request type, HTTP status and safe S3 error codes, to make background failures traceable.
- Restored automatic Host, service, and Proxy configuration sync when server Notes is enabled. Configuration checks and uploads no longer depend on Notes database checks succeeding.

## [0.3.94] - 2026-10-01

### Fixed
- Fixed Save Host appearing stuck when adding services while remote SSH checks or port forwards respond slowly. Unchanged connections now remain active when saving host edits.
- Added a saving indicator and duplicate-submit protection to the host editor; failed saves keep the draft available for retry.

## [0.3.93] - 2026-10-01

### Added
- Added local-only clipboard history on macOS and Linux for the latest 20 text and image entries, with a compact picker, deletion and clearing.
- Added Settings > Shortcuts to customize or disable clipboard history, defaulting to Control + Option + V on macOS and Ctrl + Alt + V on Linux.

### Fixed
- On macOS, clipboard history now opens beside the text caret and pastes a selected entry directly into the original input, preserving the selection and returning typing focus with the caret after the pasted content.

## [0.3.92] - 2026-09-29

### Fixed
- Fixed long Notes flickering, losing focus, and jumping to the top after server saves; sync messages now appear in a compact, fixed bottom status bar without shifting the editor.

## [0.3.91] - 2026-09-28

### Improved
- Notes search, folder expansion and opening notes respond faster in large server workspaces while preserving background refresh and conflict protection.
- App updates automatically upgrade an older connected Notes Server, with a backup, identity checks and rollback on failure. Existing notes and drafts are preserved.

## [0.3.90] - 2026-09-28

- When connecting to an existing Notes workspace, you can keep a local backup and use server notes without merging or overwriting either copy.

- Simplified Notes Server settings to the current Server Host and a Restart button.

- Removed the option to switch back to local Notes after migration; the original database is retained only for recovery.

- Require Notes Server setup on first launch, show migration progress, and unlock the app only after the server workspace is ready.

### Added
- Vault now supports renaming and replacing private keys without changing Host or Notes references, with a redesigned searchable list, action icons, and clearer editing dialogs.
- Notes Server setup now prioritizes existing Hosts and reuses their authentication. New Hosts created during setup also appear in the Hosts panel.
- Added a Vault panel for reusable SSH private keys, automatic migration of existing Host keys, and key selection in Hosts, jump hosts, and Notes Server. Plain configuration exports now contain key references instead of private keys.
- Added Notes Server settings, SSH deployment with a bundled Linux runtime, systemd lifecycle controls, verified migration, API-backed Notes, persistent offline drafts, conflict recovery, and downloadable server backups.
- All registered main panels (including Hosts, Proxy, Kubernetes, SQL, and Notes) can open in separate windows and merge back without losing terminal sessions, logs, or unsaved editor content. Closing a detached window merges it back.
- Added a Kubernetes Overview with cluster-wide resource counts, per-node CPU/memory/GPU allocation and usage, and node filesystem and persistent-volume capacity. Missing metrics and permissions are clearly indicated.

### Fixed
- Vault private key imports now open the default SSH key directory (`~/.ssh`), falling back to the home directory when unavailable.
- Fixed clipped and misaligned main-window navigation after detaching a panel; the sidebar now retains its original icons and spacing.
- Fixed missing Pod CPU and memory usage when the cluster Metrics API provides data; restored live refresh in Workloads → Pods.
- Pod lists and details now show Terminating, initialization progress, readiness, image-pull and container failures, and completion instead of relying only on the API phase.

## [0.3.89] - 2026-09-28

### Added
- Notes sharing now supports permanent links with publicly readable pages and assets under `notes/public/`. Deleting a share removes its public files.

## [0.3.88] - 2026-09-25

### Added
- Host settings now include Forward SSH agent, enabled by default. SSH terminals forward the first jump server’s key, or the target key for direct connections, without uploading private keys or requiring a local SSH agent.
- Local, SSH, and Kubernetes terminals now offer a compact search box in the top-right corner, with match highlighting, result counts, and previous/next navigation. Open it with ⌘F on macOS or Ctrl+F on Windows.

### Changed
- Reduced the terminal search box width by 30% to cover less terminal output.

### Fixed
- Fixed forwarded-key authentication failing in Git and OpenSSH clients after agent extension requests.

## [0.3.87] - 2026-09-21

### Fixed
- Fixed garbled Chinese input in macOS Local terminals launched with a Linux-style UTF-8 locale.

### Added
- Windows terminals now copy highlighted text on right-click and paste on the next right-click after the selection clears.

## [0.3.86] - 2026-09-21

### Fixed
- Fixed garbled Chinese input in Local shell when the app starts without a UTF-8 locale.

### Changed
- Windows now uses bundled Inter and Source Han Sans for consistent English and Chinese text, with larger small controls and clearer text weights. macOS keeps its existing typography.
- Windows addresses, ports, and default code views now use bundled JetBrains Mono, including the SQL editor's default font. Comic mode and saved editor font sizes are preserved.

## [0.3.85] - 2026-09-19

### Changed
- Shortened the local terminal button and tab titles to Local.
- SQL Editor now marks the current executable statement with a continuous, full-width light gray background instead of blue highlights behind individual text fragments.
- Windows now shows the app version and live memory usage in the native window title bar, removing the duplicate title from the Hosts toolbar. macOS keeps its existing layout.

## [0.3.84] - 2026-09-19

### Fixed
- Fixed Windows local terminals leaving background helper processes and output threads behind after the shell exits or its tab closes.

### Changed
- Removed the unused top menu bar on Windows to give the workspace more room.

## [0.3.83] - 2026-09-19

### Fixed
- Fixed Windows startup failing with an `EPERM: operation not permitted, fsync` error when initializing or migrating the Notes database.

## [0.3.82] - 2026-09-19

### Added
- Open local shell tabs with the new Local Terminal button; Windows uses PowerShell.
- Settings > Terminal now offers font, size, and theme preferences for local, SSH, and Kubernetes terminals, with live updates after saving.
- Open independent SSH terminal tabs from each Host, with numbered names, retained sessions across page switches, and a draggable bottom panel.

### Changed
- Terminals default to Monaco with an included JetBrains Mono fallback and a font size of 18, while retaining the existing dark theme.
- SSH tabs now close automatically when their remote shell exits, including after `exit`; connection failures still retain their diagnostic tab.
- SSH and local terminal tabs omit the leading icon and are two character widths narrower, retaining a 15-character title area, ellipsis for long names, and the full title on hover.
- Service Manager now fills the available window width and height, with independently scrolling Hosts and a resizable terminal workspace.

### Fixed
- SSH and Kubernetes terminals now preserve their inner spacing when resized, keeping the final input line and cursor fully visible.

## [0.3.80] - 2026-09-13

### Added
- Notes share links can now be shortened through a configurable Shlink service in Settings > Notes.

### Changed
- Closing the last Notes tab now shows an empty workspace instead of closing the window. Quitting always asks for confirmation and shows Notes cloud sync status when S3 is configured, including when already synced.
- Moved Notes save/sync status to the top of the sidebar, using a single truncated line with the full status on hover to free editor space.
- Notes uploads now wait for 30 seconds of inactivity, with a five-minute maximum wait during continuous editing. Leaving Notes triggers an upload; failures back off automatically. Notes shows local/cloud save status, and quitting with unsynced changes offers a choice to wait, quit with local changes, or cancel.
- Notes now save locally in SQLite and automatically migrate existing local and legacy cloud data. S3 sync transfers one encrypted Notes database, including hierarchy, with recovery backups.
- Notes checks remote versions every five seconds while open. Remote updates require manual Sync before editing; offline editing requires risk confirmation. Divergent local and remote changes block synchronization and preserve both copies. Without S3 configured, Notes remains unrestricted.
- Refined the Host edit Forwarding Rules and Services tabs with single-line table headers, row-level add/edit flows, interactive action menus, and compact spacing that matches the existing neutral app palette.
- Services start commands now open in a polished Bash code editor when adding or editing services.
- Unified renderer UI control icons and packaged Note attachment icons on local Iconify/Lucide or Iconify-sourced artwork.

### Fixed
- Fixed Forwarding Rules and Services action menus showing text and buttons from the rows underneath.

## [0.3.79] - 2026-08-30

### Changed
- Redesigned the host edit dialog: the connection path is now a vertical stepper with collapsible per-hop cards (summary row plus on-demand editor and a ••• menu for move, duplicate, and delete), forwarding rules use compact Local → Remote endpoint groups under a two-tier header, and Services show fixed-height rows whose Start Command renders as a single-line preview that expands into a multiline Bash editor. The dialog also introduces a Connection Name field, ghost-style Paste Config and Reset Changes actions, and a stable height when switching tabs.

### Fixed
- Fixed cloud sync creating a series of "(Conflict)" Note copies that capture intermediate typing states when you keep typing in Notes while a sync round is running.

## [0.3.78] - 2026-08-28

### Added
- The changelog dialog now highlights releases newer than the user's previous installed version through the current version.

### Changed
- Settings now shows cleaner error messages when an operation fails.
- SQL result cell value popups now use one Raw-first dialog for viewing and updating values, with formatted JSON, HTML previews, Markdown, SQL, and other detected views still available.
- SQL cell value Raw editors now use the same compact font size as the result table, while the generated Update SQL panel keeps its smaller fixed size.
- SQL mutation result summaries now use a compact success panel with matched rows, changed rows, warnings, and duration, while omitting raw MySQL text and copy-summary controls.

### Fixed
- Fixed SQL result cell edits so a successful generated UPDATE immediately refreshes the visible table value and the cached result.
- Fixed SQL cell edit dirty-state tracking after an update, so editing a value back to a previously displayed value can still be executed when it differs from the current cell value.
- Fixed SQL result table arrow-key behavior so Up and Down move the highlighted row instead of scrolling the table.
- SQL cell value popup search now works in the Raw editor, highlights matches immediately while typing, and keeps focus in the search box when pressing Enter.

## [0.3.77] - 2026-08-26

### Fixed
- Fixed SQL cell value details so JSON fields open in the formatted viewer from the detail button, while double-click opens formatted JSON in the editor when updates are supported.
- Fixed SQL cell editor layout overflow when long JSON or generated UPDATE statements are displayed, while generated SQL keeps edited JSON compact.

## [0.3.76] - 2026-08-25

### Changed
- Consolidated shared renderer tab, dropdown menu, and fixed-row virtual scrolling helpers for more consistent keyboard, focus, and large-list behavior across Settings, Hosts, Kubernetes, and SQL result views.
- Split main-process window/menu, IPC channel, and Kubernetes IPC handling into focused modules to make the application startup structure easier to read and maintain.

## [0.3.75] - 2026-08-23

### Added
- SQL query results can now be exported to Excel (.xlsx) or CSV (.csv). Excel exports style the header row (dark fill with white text) and auto-fit each column's width to its longest cell.
- SQL result table columns are now resizable by dragging the divider between column headers.

## [0.3.74] - 2026-08-22

### Added
- SQL editor completion now suggests enum values when the caret is after an enum field comparison such as `type =` or `s.type =`.

### Changed
- SQL table, alias, and enum-field resolution now uses the ANTLR-backed MySQL parser from `dt-sql-parser`.
- SQL enum-field tooltips now use a compact Field/Type/Null/Description/Enum Values grid with parsed enum labels and default markers.

### Fixed
- SQL enum-value completion now opens after optional whitespace following `=`, such as `type = `.
- SQL enum-value and alias-field completion now actively starts after typing `=`, whitespace, or `.`, even if the previous completion popup was closed.
- SQL enum-field table tooltips now open reliably from a double-click in the SQL editor instead of depending on hover-frame activation.
- SQL enum-field table tooltips now resolve repeated tables in multi-table `UPDATE` statements.
- SQL enum-field table tooltips now resolve table names when a statement starts after a leading SQL comment.

## [0.3.73] - 2026-08-22

### Fixed
- Large encrypted S3 conflict-recovery snapshots now validate correctly, so Notes conflicts with many or large notes can still be restored.
- Notes in-page search no longer tries to focus or highlight unmounted editors during page changes or shutdown.

### Changed
- Notes save and shutdown failures now include bounded renderer error details in the main-process failure message, improving diagnostics without exposing sensitive content.

## [0.3.72] - 2026-08-21

### Fixed
- SQL enum-field table tooltips now surface enum columns whose comment has stray leading or trailing whitespace (for example `t_teaching_module.type`).
- Pressing Escape or clicking outside now dismisses the SQL enum-field tooltip, and double-clicking the table name reopens it.

## [0.3.71] - 2026-08-20

### Changed
- Reworked S3 synchronization into a finalized v4 object layout with a shared SigV4 request layer and per-note versioned storage; the retired v1/v2/v3 prefixes are no longer used.

## [0.3.70] - 2026-08-20

### Added
- Notes can now create expiring S3 share links. Shared Notes are published as single static HTML snapshots, with 24-hour, 3-day, or 7-day signed links, signed Rich Text media, link history, copy actions, and S3 share deletion.

### Changed
- The Notes share dialog is now narrower and more compact, with one-line current-link and history rows.
- Shared Note code blocks now use the same bounded syntax highlighting and inline styling as Note PDF/Rich Text output.

## [0.3.69] - 2026-08-19

### Added
- A "What's New" dialog that shows the full changelog on first launch after an update, with Chinese/English tabs.

### Changed
- The SQL cell editor's Execute button now greys out when there are no changes or after a successful update (with a hover hint), and shows inline success/error status.

## [0.3.68] - 2026-08-18

### Added
- Inline cell editing in SQL query results: double-click a result cell to edit its value and run a generated UPDATE statement.

## [0.3.67] - 2026-08-18

### Changed
- Improved SQL auto-completion for tables, columns, and keywords.

## [0.3.66] - 2026-08-18

### Changed
- Small UI and layout refinements for the SQL and Kubernetes pages.

## [0.3.65] - 2026-08-15

### Changed
- Removed bundled code and CJK fonts so the app uses the native system fonts. This reduces the package size while keeping the interface crisp on every platform.

## [0.3.64] - 2026-08-15

### Changed
- Polished the Kubernetes browser and the SQL page layout and styling.

## [0.3.63] - 2026-08-14

### Changed
- Tuned the release workflow and packaging metadata.

## [0.3.62] - 2026-08-10

### Added
- Untitled SQL drafts are now saved automatically and restored after a restart, separately per environment (Production/Development).
- Richer Kubernetes resource summaries, pod interactions, and cluster session handling.

### Changed
- Broad polish across the Kubernetes workspace, drawers, and SQL statement editing.

## [0.3.61] - 2026-08-05

### Changed
- Improved the SQL page and result handling.

## [0.3.60] - 2026-08-03

### Added
- A single-instance lock now prevents a second copy of the app from opening the same user data, protecting against corrupted settings and conflicting writes.

## [0.3.59] - 2026-08-02

### Changed
- Improved Kubernetes client reliability and the Kubernetes page.

## [0.3.58] - 2026-08-02

### Added
- Virtualized scrolling for SQL query results, so large result sets stay smooth.

## [0.3.57] - 2026-08-01

### Added
- Virtualized SQL result tables and further Notes improvements.

## [0.3.56] - 2026-07-31

### Added
- SQL credentials are now protected with the operating-system credential store.
- Improved SQL statement parsing and result rendering.

## [0.3.55] - 2026-07-31

### Added
- SQL auto-completion: type or press Ctrl+Space to see keywords, tables, and columns.

## [0.3.54] - 2026-07-30

### Added
- Inline highlighting of the SQL statement that would be executed.

## [0.3.53] - 2026-07-30

### Added
- Expanded SQL completion and runtime support.

## [0.3.52] - 2026-07-30

### Added
- A startup S3 sync gate that keeps the app on a loading state until the initial cloud reconciliation finishes.

## [0.3.51] - 2026-07-30

### Added
- Virtualized SQL result table for fast, scrollable large results.
- Proxy Strategy Groups view: select a node per group and see live download/upload rates.

## [0.3.50] - 2026-07-30

### Added
- A font toggle (Default / Comic) for the SQL editor, with a locally bundled Comic Mono face.

## [0.3.49] - 2026-07-30

### Changed
- Refined the SQL page.

## [0.3.48] - 2026-07-30

### Changed
- Improved the SQL runtime and Notes page.

## [0.3.47] - 2026-07-30

### Changed
- Persistent Notes tree view state and rich text editor improvements.

## [0.3.46] - 2026-07-30

### Added
- A complete SQL query workspace: sign in, browse and run saved queries, edit with CodeMirror, and view structured results.
- S3 synchronization was upgraded to an encrypted, immutable v4 object layout with conflict-safe merging.

## [0.3.45] - 2026-07-29

### Changed
- Notes page refinements.

## [0.3.44] - 2026-07-29

### Added
- A durable Notes workspace apply coordinator that stages and commits tree changes safely.

## [0.3.43] - 2026-07-29

### Added
- Notes search: find notes by name, tag, language, and content, with ranked results.

## [0.3.42] - 2026-07-28

### Added
- Syntax highlighting inside rich text code blocks for 37 programming languages.

## [0.3.41] - 2026-07-26

### Added
- Notes editor font size (12-24px) and Light/Dark theme preferences, saved per device.

## [0.3.40] - 2026-07-26

### Changed
- Rich text editor improvements.

## [0.3.39] - 2026-07-26

### Changed
- Rich text editor styling refinements.

## [0.3.38] - 2026-07-26

### Changed
- Rich text editor refinements.

## [0.3.37] - 2026-07-22

### Added
- File attachments in Notes: attach files up to 25 MiB, preview supported types, and download the rest.
- Markdown export for Notes.
- Note file-type icons for attachments.

### Changed
- Notes attachments are stored as private encrypted S3 objects.

## [0.3.36] - 2026-07-22

### Changed
- Minor Notes UI tweaks.

## [0.3.35] - 2026-07-22

### Added
- A runtime data profile for the app, with related Notes settings refinements.

## [0.3.34] - 2026-07-22

### Fixed
- Resolved UI lag (jank) during typing and page interactions.

## [0.3.33] - 2026-07-20

### Changed
- Major Kubernetes workspace and pod interaction improvements, plus a hardened service runtime.

## [0.3.32] - 2026-07-20

### Changed
- Notes store and S3 sync improvements (v3 layout), plus renderer stability work.

## [0.3.31] - 2026-07-20

### Fixed
- Raised the Trilium image import budget.
- Prevented S3 note conflict storms.

## [0.3.30] - 2026-07-20

### Added
- Compact S3 sync progress display.
- Click tree nodes to toggle expansion.

### Fixed
- Trilium image/jpg attachments now import correctly.
- Marked Tiptap hard breaks import correctly.
- Subtree deletion is now responsive and recoverable.

## [0.3.29] - 2026-07-19

### Added
- Privacy-safe Sentry error reporting to catch and report crashes without sensitive data.

### Fixed
- Prevented the rich text table menu from trapping focus.

## [0.3.28] - 2026-07-19

### Added
- Import Notes from Trilium through its ETAPI, including images and attachments.

## [0.3.27] - 2026-07-19

### Added
- Refined Notes split pane and save state behavior.

## [0.3.26] - 2026-07-19

### Added
- Notion-style rich text tables.
- Improved rich text image layout, aligned with the Novel editor.

## [0.3.25] - 2026-07-19

### Changed
- Refined to-do items and Notes tree controls.

## [0.3.24] - 2026-07-19

### Added
- A Novel-style slash command menu for rich text.

### Fixed
- Kept the slash selection visible while scrolling.

## [0.3.23] - 2026-07-19

### Added
- Hierarchical Notes with a collapsible tree.
- Local LLM settings (OpenAI-compatible endpoint and model).

## [0.3.22] - 2026-07-19

### Added
- Rich text Notes with images stored in S3.

## [0.3.21] - 2026-07-19

### Added
- Local Notes with encrypted S3 backup.
- Cloud-authoritative S3 auto sync (MinIO-compatible).
- Tabbed Settings with S3 connection test.
- An independent sync encryption key and bundled note fonts.
- SQL and Notes syntax highlighting.

### Fixed
- Accept custom sync encryption passphrases.
- Align S3 credential visibility icons.

## [0.3.20] - 2026-07-18

### Added
- Kubernetes port forwarding and a log workspace.
- Custom resource columns now follow CRD printer columns.

## [0.3.19] - 2026-07-17

### Changed
- Refined the Kubernetes pod detail status UI.

## [0.3.18] - 2026-07-17

### Added
- Launch KubeVirt virtual machine consoles over VNC, including a password-free macOS flow.

## [0.3.17] - 2026-07-16

### Fixed
- Fixed Kubernetes shell Unicode input.
- Fixed app shutdown and Kubernetes shell editing.

## [0.3.16] - 2026-07-16

### Fixed
- Fixed Kubernetes context reconnect flashing.
- Improved Kubernetes selectors and resource lists.

## [0.3.15] - 2026-07-15

### Changed
- Improved Kubernetes namespace and pod log UX.

## [0.3.14] - 2026-07-13

### Changed
- Redesigned Kubernetes resources as a drawer-based workspace.

## [0.3.13] - 2026-07-12

### Changed
- Introduced a Kubernetes detail workbench.

## [0.3.12] - 2026-07-12

### Changed
- Refined Kubernetes detail interactions, namespace multiselect, and default pod log opening.

## [0.3.11] - 2026-07-12

### Added
- Multi-kubeconfig discovery: scan your .kube directory and connect any discovered context.

## [0.3.10] - 2026-07-12

### Added
- A full read-only Kubernetes browser: contexts, namespaces, workloads, network, configuration, storage, and custom resources, with virtualized tables, detail drawers, logs, and terminals.

## [0.3.9] - 2026-07-12

### Added
- Proxy node delay testing, auto-start, and live traffic streaming.

## [0.3.8] - 2026-07-12

### Added
- A runtime log writer and an improved service runtime.

## [0.3.7] - 2026-07-11

### Fixed
- Serialized proxy lifecycle operations to avoid startup/shutdown races.
- Match remote services unambiguously by service ID.

## [0.3.6] - 2026-07-11

### Added
- A full Clash-compatible proxy runtime (Mihomo core) with subscription, mixed port, system proxy, and TUN support.

## [0.3.5] - 2026-07-11

### Added
- Selectable proxy strategy groups.
- Cleaner update error handling.

### Changed
- Tightened UI density and added host identity cues.

## [0.3.4] - 2026-05-09

### Changed
- Minor UI refinements.

## [0.3.3] - 2026-05-07

### Changed
- Migrated the interface styling to Tailwind CSS.

## [0.3.2] - 2026-05-05

### Added
- Host config validation, config transfer (import/export), and a dedicated host connection layer.

### Changed
- Refactored the service runtime into a cleaner, more reliable structure.

## [0.2.17] - 2026-05-05

### Changed
- Minor styling adjustments.

## [0.2.16] - 2026-05-05

### Changed
- Minor styling adjustments.

## [0.2.15] - 2026-05-05

### Changed
- UI improvements to the host list and dialog.

## [0.2.14] - 2026-04-18

### Changed
- Service runtime and renderer refinements.

## [0.2.13] - 2026-04-18

### Changed
- UI improvements.

## [0.2.12] - 2026-04-18

### Changed
- UI improvements and design refinements.

## [0.2.11] - 2026-04-18

### Changed
- UI improvements and design refinements.

## [0.2.10] - 2026-04-11

### Added
- SSH jump-chain support: connect to a target through one or more intermediate hosts.

## [0.2.9] - 2026-04-11

### Changed
- Documentation updates.

## [0.2.8] - 2026-03-08

### Changed
- Service runtime and UI improvements.

## [0.2.7] - 2026-02-22

### Added
- App icons for all platforms.

## [0.2.6] - 2026-02-21

### Added
- Automatic update checking and download.

## [0.2.5] - 2026-02-21

### Changed
- Service and tunnel management refinements.

## [0.2.4] - 2026-02-21

### Changed
- CI/CD release workflow improvements.

## [0.2.3] - 2026-02-21

### Fixed
- Fixed automatic updates.

## [0.2.2] - 2026-02-20

### Changed
- CI/CD release workflow setup.

## [0.2.1] - 2026-02-20

### Added
- The first release of Service Manager: manage remote servers over SSH, including hosts, jump chains, tunnels, and services with live status and logs.
- Automatic updates and CI/CD packaging.
## [0.3.114] - 2026-12-23

### Fixed

- Fixed Excalidraw editing controls overlapping the save and exit actions.

