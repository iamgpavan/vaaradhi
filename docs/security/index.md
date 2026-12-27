# Security model

Vaaradhi connects to databases that hold sensitive data, so security takes priority over features. This page lists the protections the app enforces. The [threat model](./threat-model) maps each threat to its mitigation, and [Report a vulnerability](#report-a-vulnerability) says how to reach the maintainer privately.

## Principles

1. **Secrets never touch disk in plain text.** Database passwords, SSH passwords and key passphrases are stored only in the system secret store: the macOS Keychain, Windows Credential Manager, or the Secret Service on Linux. Profile metadata (host, port, user) lives in `profiles.json`, readable only by you: mode `0600` in a `0700` folder on macOS and Linux, and the owner-only profile folder ACL on Windows.
2. **Secrets are write-only from the UI.** No IPC command returns a secret. Only the Rust backend reads them, just before connecting, and holds them in buffers that are wiped when dropped.
3. **No telemetry, and no network calls except the ones you configure or turn on.** The one optional call is the [update check](../guide/privacy#network-use), off until you agree to it.
4. **Nothing sensitive is logged.** Queries, results, connection strings and secrets are never written to logs. Errors crossing IPC are reduced to generic messages.
5. **Production is read-only.** Profiles tagged `prod` are forced read-only by the backend, need an owner check (Touch ID, Windows Hello or polkit) before they open, and close after 15 minutes without use. On connections that can write, destructive statements are refused until you confirm them. See [Production safety](../guide/production-safety).
6. **SSH host keys are verified** against `~/.ssh/known_hosts` and Vaaradhi's own encrypted store. Unknown or changed keys are refused unless you explicitly trust them.
7. **Minimal web view surface.** A strict Content Security Policy (no remote scripts, styles, frames or connections), frozen prototypes, no global Tauri object, and a minimal capability allowlist that a test enforces.
8. **Query history is encrypted at rest** (AES-256-GCM, key in the secret store, 30-day retention). Production history is never written to disk; the backend decides this from the profile.
9. **Supply chain.** Lockfiles are committed, CI actions are pinned to commit SHAs, and CI runs `cargo-deny` (advisories, licence allowlist, crates.io-only sources) and `npm audit`. Dependabot proposes updates weekly. The parsers that read user or file input (the destructive-statement check, parameter binding, CSV / JSON import) are fuzzed with ClusterFuzzLite. Releases publish `SHA256SUMS` and a build provenance attestation (see [Verify the download](../guide/install#verify-the-download)).

## Report a vulnerability

Don't open a public issue. Report it privately through GitHub's **Report a vulnerability** on the [Security tab](https://github.com/iamgpavan/vaaradhi/security) of the source repository. The policy, including response times and scope, is in [SECURITY.md](https://github.com/iamgpavan/vaaradhi/blob/main/SECURITY.md).
