#!/bin/sh
# Remove everything the demo created: containers and volumes, the demo app's data
# folder and its Keychain items. Never touches the com.vaaradhi.app (real) data.
set -eu
cd "$(dirname "$0")"
docker compose down -v
rm -rf "$HOME/Library/Application Support/com.vaaradhi.demo" "$HOME/Library/WebKit/com.vaaradhi.demo"
while security delete-generic-password -s com.vaaradhi.demo >/dev/null 2>&1; do :; done
echo "demo reset"
