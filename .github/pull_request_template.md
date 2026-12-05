## What this changes

<!-- What changes for users, and why. Link the issue it closes. -->

## Checklist

- [ ] `npm run build && npm test` and the Rust checks (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`) pass.
- [ ] Tests cover the changed behaviour.
- [ ] User-visible changes update `docs/` and add an **Unreleased** entry to `CHANGELOG.md`.
- [ ] No secret can reach the UI or a log, and read-only is still enforced in the driver.
- [ ] No new web view permission, or its reason is in `docs/security/threat-model.md`.
