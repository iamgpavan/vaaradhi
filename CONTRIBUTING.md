# Contributing

Thanks for helping. Bug reports, fixes, documentation and new engines are all welcome.

## Before you start

- **Bugs and ideas:** open an [issue](https://github.com/iamgpavan/vaaradhi/issues). Never paste connection strings, passwords, production host names or query results.
- **Security vulnerabilities:** report them privately, as described in [SECURITY.md](SECURITY.md). Don't open an issue.
- **Larger changes,** such as a new engine or a change to a [decision record](https://iamgpavan.github.io/vaaradhi/decisions/): open an issue first so the approach can be agreed before you write the code.

## Set up and test

[Develop and test](https://iamgpavan.github.io/vaaradhi/contributing/) covers the requirements for each system, running the app, the checks CI runs, live tests and the demo servers. Run the checks before you push:

```bash
npm run build && npm test && node scripts/check-docs.mjs
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

## Pull requests

- Keep each pull request to one change, with a description of what it changes for users.
- Add or update tests for behaviour you change.
- Update the matching page in `docs/` and the README for anything user-visible (`scripts/check-docs.mjs` fails when a documented limit or timeout no longer matches the code), and add an entry under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).
- Keep the [security model](https://iamgpavan.github.io/vaaradhi/security/) intact: no secret may reach the UI or a log, read-only is enforced in the driver, and a new web view permission needs a reason in the threat model.

By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), the project's license.
