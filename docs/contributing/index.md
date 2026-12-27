# Develop and test

Vaaradhi is a [Tauri 2](https://v2.tauri.app/) app: a React and TypeScript front end in `src/`, and a Rust back end in `src-tauri/` that owns connections, secrets and every safety rule. Start with the [architecture](./architecture) before changing the back end.

## Requirements

- Rust (stable) and Node 22 or later.
- **macOS:** Xcode Command Line Tools.
- **Windows:** Microsoft C++ Build Tools and WebView2 (preinstalled on Windows 11).
- **Linux (Debian, Ubuntu):** `sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libsoup-3.0-dev libayatana-appindicator3-dev libdbus-1-dev pkg-config`

## Run

```bash
npm install
npm run tauri dev      # run the app with hot reload
npm run tauri build    # build installers for this system
```

A development build uses the same identifier as the installed app, `com.vaaradhi.app`, so it shares your profiles and stored passwords. To keep them apart, run the isolated [demo build](#demo-servers).

## Checks

CI runs these on every pull request. Run them before pushing:

```bash
npm run build && npm test
cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

### Live tests

Tests that need real servers are marked `#[ignore]` and run in CI on Linux. To run them locally, start PostgreSQL on port 5432 (trust authentication for your user), Redis on 6379 and MongoDB on 27017. MySQL and MariaDB run in throwaway containers on their own ports, so the tests never touch a server you already have on 3306:

```bash
docker run -d --rm --name vaaradhi-test-mysql -p 127.0.0.1:13306:3306 -e MYSQL_ALLOW_EMPTY_PASSWORD=yes -e MYSQL_ROOT_HOST=% mysql:8.4
docker run -d --rm --name vaaradhi-test-mariadb -p 127.0.0.1:13307:3306 -e MARIADB_ALLOW_EMPTY_ROOT_PASSWORD=yes mariadb:11
```

Set `VAARADHI_TEST_MYSQL_PORTS` to use other ports. Then:

```bash
cd src-tauri && cargo test -- --include-ignored
```

### Fuzzing

`src-tauri/fuzz` fuzzes the parsers that read text from the user or an import file: the destructive-statement check, query parameter binding, and CSV / JSON import. It compiles those source files on their own, without Tauri, and checks properties as well as crashes (for example, a PostgreSQL parameter value always becomes exactly one quoted literal).

```bash
cd src-tauri/fuzz
cargo test                                   # every harness over seeds + 20,000 generated inputs (stable)
cargo +nightly fuzz run params_bind          # coverage-guided, needs cargo-fuzz
```

CI runs the stable harness tests on every change. ClusterFuzzLite (`.github/workflows/fuzz.yml`) fuzzes pull requests that touch these parsers and runs longer once a week. To fuzz a new parser, add a harness function to `src-tauri/fuzz/src/lib.rs`, a target in `fuzz_targets/`, and its name in `.clusterfuzzlite/build.sh`.

## Demo servers

`scripts/demo/` has Docker containers with made-up data (a fictional bookshop) on non-default ports, and a demo build with its own identifier, `com.vaaradhi.demo`, so it never reads your real profiles or passwords. The screenshots and video in these docs come from it.

```bash
cd scripts/demo && docker compose up -d
cd ../.. && npm run tauri dev -- --config src-tauri/tauri.demo.conf.json
```

Server addresses and passwords are in [`scripts/demo/README.md`](https://github.com/iamgpavan/vaaradhi/blob/main/scripts/demo/README.md). `scripts/demo/reset.sh` removes the containers, the demo data folder and the demo secrets. `scripts/demo/record/` re-records the screenshots and video on macOS.

## Security lab

`scripts/security-lab/` is a manual checklist for what only a real app run can show: real drivers behind an intercepting proxy, data at rest, logs and the secret store. Run it after changes to connections, secrets or storage. See [`scripts/security-lab/README.md`](https://github.com/iamgpavan/vaaradhi/blob/main/scripts/security-lab/README.md).

## Pull requests

- Keep the [security model](../security/) intact: no secret may cross IPC to the UI or reach a log, and read-only stays enforced in the driver.
- A new web view permission needs a reason in the [threat model](../security/threat-model).
- A user-visible change updates the matching page under `docs/guide/`.
- Settled choices are in the [decision records](../decisions/). Propose a new record to change one.
