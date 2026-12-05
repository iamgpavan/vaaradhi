#!/bin/sh
# Made-up bookshop cache: sessions, carts, a bestseller leaderboard, an order
# event stream and feature flags. Runs once in the redis-seed container.
set -eu
R="redis-cli -h redis -a DemoOnly-rd-2026 --no-auth-warning"

until $R ping >/dev/null 2>&1; do sleep 1; done

i=1
while [ $i -le 60 ]; do
  $R HSET "session:web:$i" customer_id $((i * 17)) device "$( [ $((i % 3)) -eq 0 ] && echo ios || echo browser )" \
    started_at "2026-12-05T09:$((i % 60)):00Z" >/dev/null
  $R EXPIRE "session:web:$i" $((900 + i * 30)) >/dev/null
  i=$((i + 1))
done

i=1
while [ $i -le 25 ]; do
  $R HSET "cart:$((i * 41))" "BK-$(printf %05d $((i * 7 % 200 + 1)))" $((i % 3 + 1)) \
    "BK-$(printf %05d $((i * 11 % 200 + 1)))" 1 >/dev/null
  i=$((i + 1))
done

i=1
while [ $i -le 50 ]; do
  $R ZADD bestsellers:2026-12 $(( (60 - i) * 13 % 400 + 20 )) "BK-$(printf %05d $i)" >/dev/null
  i=$((i + 1))
done

for genre in fiction mystery science history poetry travel fantasy; do
  $R SADD genres "$genre" >/dev/null
  $R SET "page:genre:$genre:html" "<section class=\"genre\">$genre</section>" EX 3600 >/dev/null
done

i=1
while [ $i -le 120 ]; do
  case $((i % 4)) in
    0) ev=placed ;; 1) ev=paid ;; 2) ev=packed ;; *) ev=shipped ;;
  esac
  $R XADD orders:events '*' order_id $((10000 + i)) event "$ev" warehouse "HYD-1" >/dev/null
  i=$((i + 1))
done

$R LPUSH queue:emails "welcome:anika.patel1@example.com" "receipt:ben.mensah2@example.com" "receipt:chen.costa3@example.com" >/dev/null
$R SET feature:new-checkout on >/dev/null
$R SET feature:gift-wrap off >/dev/null
$R SET stats:visitors:today 18342 >/dev/null
echo "redis seed done"
