# Code signing policy

| Platform | Status |
|---|---|
| Windows | Not signed yet. We plan to apply to [SignPath Foundation](https://signpath.org/), which signs open-source projects for free. |
| macOS | Ad-hoc signature: it shows that the app is intact, not who made it. Not notarised by Apple. |
| Linux | Packages are not signed. |

Until then, [verify the download](../guide/install#verify-the-download) with its checksum and build provenance attestation.

## What gets released

Release files are built only by the public [Release workflow](https://github.com/iamgpavan/vaaradhi/blob/main/.github/workflows/release.yml), from a version tag in the [source repository](https://github.com/iamgpavan/vaaradhi). Every release needs the maintainer's manual approval. Files built on someone's own computer are never published.

## Roles

| Role | Who |
|---|---|
| Author, reviewer and approver | [iamgpavan](https://github.com/iamgpavan) |

Changes from anyone else are reviewed by the maintainer before they are merged.

## Privacy

Vaaradhi doesn't transfer any information to other systems unless you ask it to. It connects to the servers you configure. The update check stays off until you agree to it. See [Your data and privacy](../guide/privacy).
