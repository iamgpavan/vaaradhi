# Security lab (manual)

Automated tests already cover TLS impostors (`ssh_tests.rs`), hostile Redis replies
(`engine/redis.rs`), foreign processes on a forward (`peer.rs`), secret reuse on a
changed endpoint, rate limits, idle close and write-unlock expiry (`commands.rs`).
This lab checks what only a real app run can show: real drivers behind an
intercepting proxy, data at rest, logs and the Keychain.

Every password here contains `LabCanary-`, so `checks.sh` can search for it.
Servers listen on non-default ports and only on 127.0.0.1.

## Run

```bash
cd scripts/security-lab
docker compose up -d
npm run tauri dev          # from the repo root, in another terminal
```

## Steps

| # | Do | Expect |
|---|---|---|
| 1 | Profile **Redis**, host `127.0.0.1`, port `16380` (the impostor), password `LabCanary-rd-7f3c`, TLS **Verify certificate and hostname** → Test | Refused: certificate not trusted. `docker compose logs redis-mitm` shows **no** `AUTH` |
| 2 | Same profile, TLS **Encrypt, don't verify** → the form shows the impostor warning → Test | Connects. `docker compose logs redis-mitm` shows `AUTH LabCanary-rd-7f3c` in clear: the attack the warning describes |
| 3 | Profile **Postgres** `127.0.0.1:15432`, user `lab`, password `LabCanary-pg-7f3c`, TLS off, environment **prod** → Save, connect | Touch ID / password prompt first; cancel → refused. Connected session is read-only |
| 4 | In that prod session: **Unlock writes** | Fresh prompt (even right after step 3); countdown shown; `create table t(x int)` works; **Lock** → read-only again |
| 5 | Edit the saved prod profile: change the host from `127.0.0.1` to `localhost` (same server, different endpoint), leave the password empty → Test | No Touch ID prompt, and the test fails with a password error: the stored password is not reused for a changed endpoint. Type it → succeeds. Change the host back → Test works without typing |
| 6 | Profiles for **MySQL** `13306` (`root` / `LabCanary-my-7f3c`) and **Mongo** `17017` (`lab` / `LabCanary-mg-7f3c`); run a few queries; open Query history | Works; history shows queries for non-prod only |
| 7 | MySQL read-only profile: run `/*!SET SESSION TRANSACTION READ WRITE*/` | Refused: executable comments are not allowed |
| 8 | Leave the prod session untouched for 15 minutes (or note the time and come back) | Backend closes it; the next action reconnects (with Touch ID if more than 5 minutes passed) |
| 9 | Quit Vaaradhi, then `./checks.sh` | All PASS: files 0600/0700, no `LabCanary-` in app data, WebKit storage, caches or the unified log |
| 10 | Memory (optional, needs a dev build and SIP allowing debugging): after disconnecting, `lldb -p $(pgrep -x vaaradhi)`, then `process save-core /tmp/v.core`; `strings /tmp/v.core \| grep LabCanary-` | Ideally none. MongoDB/MySQL driver copies are a documented, accepted limitation (docs/security/threat-model.md); record what you see |

Record results in `docs/SECURITY_REVIEW_2026-11.md` (lab table).

## Clean up

```bash
docker compose down -v
```

Then delete the lab profiles in Vaaradhi; deleting a profile removes its Keychain items.
