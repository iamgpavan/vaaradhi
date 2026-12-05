#!/bin/bash
source "$(dirname "$0")/ui.sh"
R="docker compose -f "$HERE/../docker-compose.yml" exec -T redis redis-cli -a DemoOnly-rd-2026 --no-auth-warning"
pause() { sleep "$1"; }
# 1 home
click 40 72 0; pause 2.5
# 2 postgres overview, table, filter
click 40 135 0; pause 1; click 384 68 0; pause 2.5
click 618 68 0; pause 2.5
# 3 query: run
click 498 68 0; pause 1; click 1376 105 0; pause 2.5
# 4 diagram
click 762 68 0; pause 3
# 5 redis live tail
click 40 201 0; pause 1.5; click 1162 68 0; pause 1; click 100 305 0; pause 0.8; click 203 331 0; pause 1.5; click 1380 146 0; pause 1
for n in 10124 10125 10126; do $R XADD orders:events '*' order_id $n event placed warehouse OSL-1 >/dev/null; sleep 0.9; done
pause 1.5; click 1380 146 0; pause 0.5
# 6 redis overview
click 1220 68 0; pause 2.5
# 7 mongo json + diagram
click 40 267 0; pause 1; click 172 247 0; pause 1.5; click 1353 110 0; pause 2.5
click 254 110 0; pause 1.2; click 372 108 0; pause 0.6; click 363 129 0; pause 3
# 8 mysql overview, then home
click 40 333 0; pause 2.5
click 40 72 0; pause 2
