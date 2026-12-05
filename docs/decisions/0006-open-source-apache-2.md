# 0006 Open source under Apache-2.0

**Status:** Accepted. Decided 2026-12-05. Supersedes the earlier plan to keep the source private.

## Context

The source was private while installers were published from a separate releases repository. A private source repository blocks things users and contributors need: reading the code that handles their passwords, build provenance attestations they can verify, and free CI for outside contributions.

## Decision

Publish the source repository, with its history, under the Apache License 2.0. The documentation is published under the same license. The name "Vaaradhi" and the logo are not licensed for use as your own (Apache-2.0 section 6).

## Consequences

- Anyone can audit, build and fork the app. Releases carry a provenance attestation that links each installer to the workflow run that built it.
- Contributions arrive as pull requests from forks, so CI must stay safe for untrusted code: no secrets in pull request workflows.
- Installers stay mirrored to the releases repository, because installed copies check that repository for updates.
