# Threat model

## Assets

| Asset | Where it lives |
|---|---|
| DB / SSH passwords, key passphrases | macOS Keychain only |
| SSH private keys | User's own files (e.g. `~/.ssh`); Vaaradhi stores only the path |
| Connection metadata | `~/Library/Application Support/com.vaaradhi.app/profiles.json` (0600) |
| Query results | Memory only; never persisted unless the user exports |

## Threats and mitigations

| Threat | Mitigation |
|---|---|
| Malicious content in query results (XSS into webview) | React escaping, no `dangerouslySetInnerHTML`, strict CSP, no remote origins |
| Compromised webview calls backend to exfiltrate secrets | No command returns secrets; capability allowlist; backend validates every input |
| Secrets leaked via logs / crash reports | No secret or query logging; generic IPC errors; no telemetry |
| MITM on SSH | Strict known_hosts verification, no auto-accept |
| MITM on DB connection | TLS `require` by default; `verify-full` available |
| Accidental write / DROP on production | Prod forced read-only; write unlock is explicit and per session (planned) |
| Malicious dependency | Lockfiles, cargo/npm audit in CI, Dependabot, minimal dependency set |
| Another local user reads profiles | 0700 dir / 0600 file permissions |
| Stolen laptop | Relies on FileVault + Keychain lock; app can require Touch ID on connect (planned) |

## Out of scope

- An attacker with code execution as the same macOS user (they can read the Keychain via prompts and the user's SSH keys).
