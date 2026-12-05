# 0005 Kafka support deferred

**Status:** Accepted. Decided 2026-12-03.

## Context

Kafka was planned as one of the next engines. The Rust crate it would use, `kafka-protocol` 0.18, sizes its decode buffers from lengths sent by the broker without checking them. A hostile or broken broker could make the app allocate without bound and abort.

## Decision

Don't add Kafka until upstream releases bounded decoding, or until Vaaradhi has a minimal codec of its own that checks every length.

## Consequences

- Kafka users have no support in the meantime.
- Revisit when `kafka-protocol` releases bounded decoding for arrays and record batches. The [roadmap](../contributing/roadmap) tracks it.
