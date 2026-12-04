# Installing Vaaradhi (beta)

## Requirements

- macOS 12 Monterey or later (Apple Silicon or Intel — the build is universal)

## Install

With Homebrew:

```bash
brew tap iamgpavan/vaaradhi    # once
brew trust iamgpavan/vaaradhi  # once: Homebrew asks you to trust third-party taps
brew install vaaradhi
brew upgrade vaaradhi          # later, for updates
```

The Homebrew install also adds a `vaaradhi` terminal command:

```bash
vaaradhi --version   # vaaradhi 0.1.0-beta.6
vaaradhi update      # check GitHub for a newer release and print the upgrade command
vaaradhi --help
```

The app can also tell you about new releases: the first time it opens, it asks whether to check
for updates on launch (off unless you say yes; change it with the Info button in the left rail).

Or by hand:

1. Download `Vaaradhi_<version>_universal.dmg` from
   [iamgpavan/vaaradhi-releases](https://github.com/iamgpavan/vaaradhi-releases/releases).
2. Open the `.dmg` and drag **Vaaradhi** to **Applications**.
3. Launch it from Applications.

### Unsigned beta builds

Until builds are signed and notarised with an Apple Developer ID, macOS Gatekeeper
blocks the first launch ("Vaaradhi can't be opened because Apple cannot check it…").

The Homebrew cask clears this for unsigned builds. For a manual download, and only
for a build from [iamgpavan/vaaradhi-releases](https://github.com/iamgpavan/vaaradhi-releases):

- **System Settings:** try to open Vaaradhi once, then **Privacy & Security** → **Open Anyway**.
  (macOS 15 removed the right-click → Open shortcut.)
- **Or Terminal:** `xattr -dr com.apple.quarantine /Applications/Vaaradhi.app`

Verify what you installed matches the release checksum first. Download `SHA256SUMS`
from the same release, then:

```bash
cd ~/Downloads && shasum -a 256 -c SHA256SUMS --ignore-missing
```

Build provenance attestations (`gh attestation verify`) are not available while the
source repository is private.

## Where data lives

| What | Where |
|---|---|
| Connection profiles (no secrets) | `~/Library/Application Support/com.vaaradhi.app/profiles.json` (0600) |
| Passwords, passphrases, history key | macOS Keychain, service `com.vaaradhi.app` |
| Query history / saved queries | `…/com.vaaradhi.app/history.enc`, `saved.enc` (AES-256-GCM) |
| Trusted SSH host keys | `…/com.vaaradhi.app/known_hosts.enc` (AES-256-GCM, key in Keychain; older plain-text `known_hosts` is migrated and deleted). Your `~/.ssh/known_hosts` is also read, never written. A key you replace in Vaaradhi is accepted over the older `~/.ssh/known_hosts` entry it replaced; if that entry changes later, `~/.ssh/known_hosts` wins again |

## Uninstall

1. Delete `/Applications/Vaaradhi.app`.
2. Delete `~/Library/Application Support/com.vaaradhi.app`.
3. In **Keychain Access**, search for `com.vaaradhi.app` and delete those items.

## Reporting problems

Open an issue with steps to reproduce. **Never** paste connection strings, passwords,
hostnames of production systems or query results. See [SECURITY.md](../SECURITY.md)
for vulnerabilities.
