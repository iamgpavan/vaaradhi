# Security

Vaaradhi connects to databases that hold sensitive data. Security takes priority over features.

## Reporting a vulnerability

Do not open a public issue. Contact the maintainers privately through GitHub's
"Report a vulnerability" (Security tab). We aim to acknowledge within 3 working days.

## Security principles

1. **Secrets never touch disk in plain text.** Database passwords, SSH passwords and key
   passphrases are stored only in the macOS Keychain. Profile metadata (host, port, user)
   lives in `profiles.json` with `0600` permissions inside a `0700` app-data directory.
2. **Secrets are write-only from the UI.** No IPC command returns a secret. Only the Rust
   backend reads them, just before connecting, and holds them in zeroize-on-drop buffers.
3. **No telemetry, no network calls except the ones you configure or turn on.** The app never
   phones home on its own. The one optional call is the update check: Vaaradhi asks once whether
   to check for updates when it opens. Only if you say yes does it fetch the public release list
   from `api.github.com` (at most once a day, `User-Agent: Vaaradhi`, nothing about you or your
   connections). You can turn it off any time (Info button in the left rail).
4. **Nothing sensitive is logged.** Queries, results, connection strings and secrets are never
   written to logs. Errors crossing IPC are reduced to generic messages.
5. **Production is read-only.** Profiles tagged `prod` are forced read-only by the backend,
   and production connections close automatically after 15 minutes of inactivity.
   On write-capable connections, destructive statements (`DROP`, `TRUNCATE`, `ALTER`,
   `GRANT`/`REVOKE`, `UPDATE`/`DELETE` without `WHERE`, Redis `FLUSHALL`/`FLUSHDB`) are
   refused by the backend until the user explicitly confirms them.
6. **SSH host keys are verified** against `~/.ssh/known_hosts`. Unknown or changed keys are
   rejected unless explicitly trusted.
7. **Minimal webview surface.** Strict CSP (no remote scripts, styles, frames or connections),
   frozen prototypes, no global Tauri object, and a minimal capability allowlist.
8. **Query history is encrypted at rest** (AES-256-GCM, key in the Keychain, 30-day retention).
   Production history is never written to disk; the backend enforces this from the profile.
9. **Supply chain.** Lockfiles committed; CI actions pinned to commit SHAs; `cargo-deny`
   (advisories, licence allowlist, crates.io-only sources) and `npm audit` in CI; Dependabot weekly.

See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for details.
