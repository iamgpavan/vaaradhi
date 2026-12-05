# 0004 No telemetry

**Status:** Accepted. Recorded 2026-12-05.

## Context

A database client sees host names, schema names and query text. Any data the app sends out could carry them.

## Decision

The app sends no telemetry, crash reports or analytics. Its only network traffic of its own is an optional update check, off until the user agrees to it on first launch, which fetches the public release list from `api.github.com` at most once a day and sends nothing about the user or their connections.

## Consequences

- There is no usage data to guide priorities; feedback comes from issues and discussions.
- Crashes are known only when users report them, so bug reports need clear steps (see [Troubleshooting](../guide/troubleshooting)).
- Any future feature that needs the network must be opt-in and listed in [Your data and privacy](../guide/privacy).
