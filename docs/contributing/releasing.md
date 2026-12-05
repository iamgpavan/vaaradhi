# Releasing

## Cut a release

1. Move the `## [Unreleased]` entries in [`CHANGELOG.md`](https://github.com/iamgpavan/vaaradhi/blob/main/CHANGELOG.md) under a new `## [<version>] - <date>` heading, and add its compare link at the bottom. The release notes are cut from this entry.
2. Set the version everywhere (package.json, Cargo.toml, Cargo.lock, tauri.conf.json):
   ```bash
   node scripts/version.mjs 0.1.0-beta.1
   ```
   CI fails if these ever disagree, and the release fails if the tag does not match.
3. Commit, then tag and push:
   ```bash
   git tag v0.1.0-beta.1 && git push origin v0.1.0-beta.1
   ```
4. The **Release** workflow runs cargo-deny, `npm audit` and the tests, builds the installers
   (a universal macOS `.dmg`, Windows `.msi` and setup `.exe`, Linux `.deb`, `.rpm` and
   `.AppImage`) and attaches them to one **draft** GitHub release, together with `SHA256SUMS` and
   CycloneDX SBOMs (`npm.cdx.json`, `rust.cdx.json`). Signed builds are verified before
   that: code signature, hardened runtime, no `get-task-allow`, Gatekeeper and the
   notarisation ticket. On a public repository every installer also gets a build provenance
   attestation. The draft job waits for the maintainer's approval in the `release`
   environment, which admits only `v*` tags. Review the draft, paste the changelog entry
   as its notes, then publish.
5. Publishing runs the **Publish** workflow, again after the maintainer approves the
   `release` environment: it checks `SHA256SUMS`, copies the release to
   the public [iamgpavan/vaaradhi-releases](https://github.com/iamgpavan/vaaradhi-releases)
   repo, and updates the cask in
   [iamgpavan/homebrew-vaaradhi](https://github.com/iamgpavan/homebrew-vaaradhi).
   Unsigned builds get a cask step that clears the quarantine flag; signed ones don't.

### Publish token (one-time setup)

Create a fine-grained personal access token: resource owner `iamgpavan`, only the
repositories `vaaradhi-releases` and `homebrew-vaaradhi`, permission **Contents: Read and
write**. Save it as the `PUBLISH_TOKEN` secret of this repository.

Without the Apple secrets the release is named "(UNSIGNED)" and marked pre-release.
Tags containing `-` (e.g. `-beta.1`) are marked as pre-releases.

## Signing and notarisation (one-time setup)

Needs an Apple Developer Program membership (owned by the organisation, not a person).

1. Create a **Developer ID Application** certificate and export it as `.p12`.
2. Create an app-specific password for the Apple ID used to notarise.
3. Add repository secrets (Settings → Secrets → Actions):

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | base64 of the `.p12` (`base64 -i cert.p12 \| pbcopy`) |
| `APPLE_CERTIFICATE_PASSWORD` | `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Org Name (TEAMID)` |
| `APPLE_ID` | Apple ID email used for notarisation |
| `APPLE_PASSWORD` | the app-specific password |
| `APPLE_TEAM_ID` | 10-character team ID |

With these present the workflow signs with the hardened runtime and notarises
automatically; Gatekeeper then opens the app without warnings.

## Local builds

```bash
npm run tauri build                                   # host architecture
npm run tauri build -- --target universal-apple-darwin  # needs both rust targets
```

Output: `src-tauri/target/release/bundle/{macos,dmg}/`. Local builds are not notarised.

## Auto-update (not enabled yet)

Tauri's updater downloads `latest.json` and the update anonymously, so it cannot read
releases from a **private** repository. Enable it once the repo is public (or releases are
hosted elsewhere):

1. `npx tauri signer generate -w ~/.tauri/vaaradhi.key` — keep the private key out of git;
   store it and its password as `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets.
2. Add `tauri-plugin-updater`, put the **public** key and the release endpoint in
   `tauri.conf.json` (`plugins.updater`), and set `createUpdaterArtifacts: true` in `bundle`.
3. Updates are then verified against that key before installation.
