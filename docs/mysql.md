# SQL connections

Single-click a favorite to review its settings. Double-click to submit the login form for Production, Development or a saved MySQL connection.

Direct MySQL sessions restore the open tabs in order, including unsaved edits and the selected tab. Drafts are encrypted in the local app profile per connection and database. Restoring tabs does not restore result rows or run SQL. Explicitly closing a tab removes it from the next session.

Open SQL. Production and Development use their existing sign-in and saved query services. Use the connection picker to switch or the back arrow to return to Favorites. Select a table or view to browse its content. Switch to Query to resume editing. Direct MySQL queries are saved separately by connection and database using OS encryption in the current application profile.

Selecting Production or Development from Favorites opens Sign in with the last saved username for that environment. A masked placeholder indicates saved credentials. Click Sign in without typing a replacement password to reuse them. Back keeps credentials. Sign out removes them for that environment. Switching from a query workspace tries the selected connection first and shows the login form if it fails.

For MySQL select TCP/IP, Socket or SSH. Use Test connection to verify authentication, then Connect. Leave Database blank to browse available databases. Add to Favorites and Save changes store the connection passwords and selected key path using OS encryption in the current profile. The key file itself stays in place. For older favorites, enter the password and click Save changes once.

SSH checks the negotiated host key against plain host entries in ~/.ssh/known_hosts. Enter an SSH password or choose a key using the key button. With neither supplied, SSH uses ~/.ssh/id_ed25519. AWS IAM, Vault, remote sockets and insecure authentication options are unavailable.

## Optional SSH profile import

In SQL, use the folder button below Favorites to open a trusted local JSON file. Keep it outside source control and synced folders, accessible only to your account. It contains a plaintext database password. Use a least-privilege account. On Windows use an absolute path such as C:/Users/me/.ssh/id_ed25519.

```json
{
  "sshHost": "server.example.org",
  "sshPort": 22,
  "sshUser": "developer",
  "keyPath": "/home/me/.ssh/id_ed25519",
  "fingerprint": "SHA256:REPLACE_WITH_VERIFIED_SSH_HOST_KEY_FINGERPRINT",
  "host": "127.0.0.1",
  "port": 3306,
  "database": "example",
  "user": "reader",
  "password": "replace"
}
```

Use an unencrypted SSH key and the verified SHA256 fingerprint of the negotiated server host key. The database address is relative to the SSH server. The main process uses ssh2 and mysql2. Each action opens a new session. Session variables and transactions do not span requests.

Ctrl/Cmd+Enter runs the selection or current statement with the database user's permissions. Cancellation closes the client connection and cannot undo committed writes. Direct requests time out after 30 seconds. Content displays 100 rows per page. Query uses the toolbar limit and supports Excel and CSV export for tabular results.
