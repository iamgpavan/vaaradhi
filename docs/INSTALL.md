# Installing Vaaradhi (beta)

## Requirements

- macOS 12 Monterey or later (Apple Silicon or Intel — the build is universal)

## Install

1. Download `Vaaradhi_<version>_universal.dmg` from the GitHub release.
2. Open the `.dmg` and drag **Vaaradhi** to **Applications**.
3. Launch it from Applications.

### Unsigned beta builds

Until builds are signed and notarised with an Apple Developer ID, macOS Gatekeeper
blocks the first launch ("Vaaradhi can't be opened because Apple cannot check it…").

Only do this for a build you downloaded from the official repository:

- **Finder:** right-click Vaaradhi in Applications → **Open** → **Open**. macOS remembers the choice.
- **Or Terminal:** `xattr -dr com.apple.quarantine /Applications/Vaaradhi.app`

Verify what you installed matches the release checksum first. Download `SHA256SUMS`
from the same release, then:

```bash
cd ~/Downloads && shasum -a 256 -c SHA256SUMS --ignore-missing
```

When the repository is public, also check that the `.dmg` was built by the release
workflow (needs the GitHub CLI):

```bash
gh attestation verify ~/Downloads/Vaaradhi_*_universal.dmg --repo iamgpavan/vaaradhi
```

## Where data lives

| What | Where |
|---|---|
| Connection profiles (no secrets) | `~/Library/Application Support/com.vaaradhi.app/profiles.json` (0600) |
| Passwords, passphrases, history key | macOS Keychain, service `com.vaaradhi.app` |
| Query history / saved queries | `…/com.vaaradhi.app/history.enc`, `saved.enc` (AES-256-GCM) |
| Trusted SSH host keys | `…/com.vaaradhi.app/known_hosts` (plus your `~/.ssh/known_hosts`) |

## Uninstall

1. Delete `/Applications/Vaaradhi.app`.
2. Delete `~/Library/Application Support/com.vaaradhi.app`.
3. In **Keychain Access**, search for `com.vaaradhi.app` and delete those items.

## Reporting problems

Open an issue with steps to reproduce. **Never** paste connection strings, passwords,
hostnames of production systems or query results. See [SECURITY.md](../SECURITY.md)
for vulnerabilities.
