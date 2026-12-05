---
layout: home

hero:
  name: Vaaradhi
  text: A bridge to your databases
  tagline: A desktop client for PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB, with built-in SSH tunnels. Passwords stay in the system keychain and production connections stay read-only.
  image:
    src: /logo.png
    alt: Vaaradhi
  actions:
    - theme: brand
      text: Install
      link: /guide/install
    - theme: alt
      text: Security model
      link: /security/
    - theme: alt
      text: Source on GitHub
      link: https://github.com/iamgpavan/vaaradhi

features:
  - title: Passwords in the system keychain
    details: Database passwords and SSH passphrases are stored in the macOS Keychain, Windows Credential Manager or the Linux Secret Service, never in a file.
  - title: Production stays read-only
    details: Connections tagged Prod are read-only in the backend, ask for Touch ID, Windows Hello or your password, and close after 15 minutes idle.
  - title: No telemetry
    details: The app makes no network calls except to the servers you configure, plus an optional daily update check that you turn on yourself.
  - title: Five engines, one window
    details: PostgreSQL, MySQL / MariaDB, SQLite, Redis and MongoDB, with unlimited connections and tabs, SSH tunnels and an overview per server.
---

<div class="demo">
  <video src="/demo/vaaradhi-demo.mp4" poster="/screenshots/postgres-query.png" controls muted playsinline preload="none" width="1440" height="880"></video>
</div>

*Vaaradhi* is Telugu (వారధి) for **bridge**. The app is in beta (v0.1). The demo above uses made-up data from the [demo servers](/contributing/#demo-servers).

<style>
.demo { max-width: 1152px; margin: 48px auto 16px; padding: 0 24px; }
.demo video { width: 100%; height: auto; border-radius: 12px; border: 1px solid var(--vp-c-divider); }
</style>
