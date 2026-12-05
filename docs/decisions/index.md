# Decision records

Each record states one settled decision, why it was made, and what it costs. Records are not edited after they are accepted: to change a decision, add a new record that supersedes the old one and link the two.

| Record | Decision | Status |
|---|---|---|
| [0001](./0001-tauri-and-rust) | Tauri 2 with a Rust back end | Accepted |
| [0002](./0002-secrets-in-os-store) | Secrets only in the system secret store | Accepted |
| [0003](./0003-production-read-only) | Production connections are read-only | Accepted |
| [0004](./0004-no-telemetry) | No telemetry | Accepted |
| [0005](./0005-kafka-deferred) | Kafka support deferred | Accepted |
| [0006](./0006-open-source-apache-2) | Open source under Apache-2.0 | Accepted |

To propose a record, copy the structure of an existing one (status, context, decision, consequences) into the next number and open a pull request.
