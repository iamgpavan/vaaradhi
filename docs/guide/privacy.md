# Your data and privacy

Vaaradhi keeps everything on your computer. Connection details are in a file readable only by you, passwords are in the system secret store, and query history is encrypted. The app sends nothing about you or your databases anywhere.

## Where data lives

The data folder is named after the app identifier, `com.vaaradhi.app`:

| System | Data folder |
|---|---|
| macOS | `~/Library/Application Support/com.vaaradhi.app` |
| Windows | `%APPDATA%\com.vaaradhi.app` |
| Linux | `~/.local/share/com.vaaradhi.app` (or `$XDG_DATA_HOME/com.vaaradhi.app`) |

| What | Where |
|---|---|
| Connection profiles, without passwords | `profiles.json` in the data folder, readable only by you |
| Database passwords, SSH passwords and passphrases, the history key | The system secret store (macOS Keychain, Windows Credential Manager, or the Secret Service on Linux), under the service `com.vaaradhi.app` |
| Query history (30 days) and saved queries | `history.enc` and `saved.enc` in the data folder, encrypted with AES-256-GCM |
| SSH host keys you trusted in Vaaradhi | `known_hosts.enc` in the data folder, encrypted with AES-256-GCM |
| Open tabs, pane widths, theme | The app's web view storage, on your computer |

Queries run on production connections are never written to `history.enc`.

## Network use

Vaaradhi connects only to the databases and SSH servers you configure, and makes one optional call of its own: the update check. The first time the app opens, it asks whether to check for updates on launch. Only if you agree does it fetch the public release list from `api.github.com`, at most once a day, with the user agent `Vaaradhi` and nothing about you or your connections. Turn it off with the **Info** button at the bottom of the left rail.

There is no telemetry, crash reporting or analytics. Queries, results, connection strings and secrets are never written to logs.

For the full list of protections, see the [security model](../security/).
