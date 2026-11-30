#!/usr/bin/env bash
# Post-session checks for the security lab: run after connecting to the lab servers
# (README.md), then quitting Vaaradhi. Read-only: it only searches and lists.
set -uo pipefail

CANARY="LabCanary-"
APP_DATA="$HOME/Library/Application Support/com.vaaradhi.app"
fail=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi; }

echo "== Data at rest"
check "profiles.json is 0600" '[ "$(stat -f %Lp "$APP_DATA/profiles.json")" = 600 ]'
check "app data dir is 0700" '[ "$(stat -f %Lp "$APP_DATA")" = 700 ]'
for dir in "$APP_DATA" "$HOME/Library/WebKit/com.vaaradhi.app" "$HOME/Library/Caches/com.vaaradhi.app" "$HOME/Library/Saved Application State/com.vaaradhi.app.savedState"; do
  [ -e "$dir" ] || continue
  check "no lab password in ${dir/#$HOME/~}" "! grep -rIaq '$CANARY' '$dir' 2>/dev/null"
done

echo "== Logs (last 2 hours)"
check "no lab password in unified log" \
  "! log show --last 2h --predicate 'process == \"vaaradhi\" OR process == \"Vaaradhi\"' 2>/dev/null | grep -q '$CANARY'"

echo "== Keychain (metadata only, secrets are not printed)"
security dump-keychain 2>/dev/null | grep -A3 '"svce"<blob>="com.vaaradhi.app"' | grep '"acct"' | sed 's/^/      /' || true
echo "      Each entry should be <profile-uuid>:<kind> or vault-key. Reading one with"
echo "      'security find-generic-password -s com.vaaradhi.app -a <acct> -w' must prompt."

exit $fail
