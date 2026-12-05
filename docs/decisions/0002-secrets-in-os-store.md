# 0002 Secrets only in the system secret store

**Status:** Accepted. Recorded 2026-12-05.

## Context

Connection profiles are convenient to keep in a file, but a password in a file can leak through backups, sync tools or a copied folder.

## Decision

Database passwords, SSH passwords, key passphrases and the history encryption key are stored only in the system secret store: the macOS Keychain, Windows Credential Manager, or the Secret Service on Linux. `profiles.json` holds everything else and no secret. The UI can write a secret but never read one back.

## Consequences

- Copying or syncing the data folder does not move passwords; a profile restored elsewhere asks for its password again.
- On Linux, a running keyring (such as GNOME Keyring or KWallet) is required to save passwords.
- The secret store service name follows the app identifier, so builds with another identifier, such as the demo build, keep separate secrets.
