# 0003 Production connections are read-only

**Status:** Accepted. Recorded 2026-12-05.

## Context

The worst outcome for a database client is an accidental write to production: a statement run in the wrong tab, or a laptop left unlocked with a production session open.

## Decision

A profile tagged `prod` is read-only, enforced in each driver with the engine's own mechanism, not only in the UI. Opening it needs an owner check (Touch ID, Windows Hello, or the user's password through polkit), and the back end closes it after 15 minutes without use. Writes can be unlocked for one session for 15 minutes, with a fresh owner check every time. Production queries are not written to the history file. Details are in [Production safety](../guide/production-safety).

## Consequences

- Changing production data takes deliberate steps, which is the point and also a cost for people who do it often.
- Where no owner check is available (no Windows Hello, no polkit policy, the Linux AppImage), production connections are refused rather than opened without one.
- Every new engine must implement read-only in its driver; [Adding a database](../contributing/adding-a-database) lists it as a requirement.
