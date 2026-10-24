#!/bin/sh
# Cargo runner for macOS dev builds (`tauri dev` / `cargo run`).
#
# Linker ad-hoc signatures change on every build, so macOS treats each rebuild
# as a new app and re-prompts for every Keychain item. Signing with a fixed
# certificate and identifier keeps the app's identity stable across rebuilds.
#
# One-time setup: Keychain Access > Certificate Assistant > Create a Certificate,
# name "Vaaradhi Dev", Self-Signed Root, type Code Signing. Without it the binary
# runs as-is (ad-hoc signed). Test binaries are never re-signed.
IDENTITY="${VAARADHI_SIGN_IDENTITY:-Vaaradhi Dev}"

if [ "$(basename "$1")" = "vaaradhi" ]; then
  if security find-certificate -c "$IDENTITY" >/dev/null 2>&1; then
    codesign --force --sign "$IDENTITY" --identifier com.vaaradhi.app "$1" >/dev/null 2>&1 \
      || echo "dev-run: signing with \"$IDENTITY\" failed; running ad-hoc signed" >&2
  else
    echo "dev-run: no \"$IDENTITY\" certificate; Keychain will re-prompt after rebuilds" >&2
  fi
fi
exec "$@"
