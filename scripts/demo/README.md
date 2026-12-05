# Demo

Made-up data and an isolated app build for screenshots, recordings and trying Vaaradhi
without touching your own connections.

The demo build uses the identifier `com.vaaradhi.demo`, so it has its own data folder
(`~/Library/Application Support/com.vaaradhi.demo`) and its own Keychain service. Your
installed app (`com.vaaradhi.app`) and its profiles are never read.

## Run

```bash
cd scripts/demo
docker compose up -d                                              # seeded servers
cd ../.. && npm run tauri dev -- --config src-tauri/tauri.demo.conf.json
```

## Servers

| Engine | Address | User | Password | Database |
|---|---|---|---|---|
| PostgreSQL 17 | `127.0.0.1:25432` | `demo` | `DemoOnly-pg-2026` | `bookshop` |
| MySQL 8.4 | `127.0.0.1:23306` | `root` | `DemoOnly-my-2026` | `warehouse` |
| Redis 8 | `127.0.0.1:26379` | (none) | `DemoOnly-rd-2026` | 0 |
| MongoDB 8 | `127.0.0.1:27018` | `demo` | `DemoOnly-mg-2026` | `catalog` |

All data is fictional: a bookshop with 1,500 customers, 12,000 orders and 3,000
reviews (PostgreSQL), warehouse stock (MySQL), sessions, carts, a leaderboard and an
order event stream (Redis), and a product catalogue (MongoDB). Emails use
`example.com`. The passwords exist only in these throwaway containers.

## Reset

```bash
scripts/demo/reset.sh
```

Stops the containers, deletes their volumes, the demo data folder and the demo
Keychain items.

## Record

`record/record.sh` drives the demo window with `cliclick` and AppleScript and records
only that window's region with `ffmpeg`. It needs Screen Recording and Accessibility
permission for the terminal, and the five demo connections created in the app
(Bookshop, Bookshop live, Warehouse, Catalog, Cache). Click positions assume a
1440x880 window; the script sets that size. Check every frame before publishing.

The screenshots and video in `docs/public/` come from this setup.

### Music

The video's background track is original: `record/music.py` synthesizes every sound
(no samples, loops or recordings), so it carries no third-party copyright. Rebuild and
add it to a new recording:

```bash
python3 scripts/demo/record/music.py /tmp/music.wav
ffmpeg -i /tmp/music.wav -af "aecho=0.8:0.6:90|180:0.22|0.14,highpass=f=30,lowpass=f=9000,acompressor=threshold=-18dB:ratio=2.5:attack=10:release=200,afade=t=in:d=1.2,afade=t=out:st=55:d=3.5,loudnorm=I=-18:TP=-1.5" -c:a aac -b:a 192k /tmp/music.m4a
ffmpeg -i video.mp4 -i /tmp/music.m4a -map 0:v -map 1:a -c copy -shortest out.mp4
```
