#!/bin/bash
# Record the demo video. Needs: the demo app running (see ../README.md) with its
# five demo connections, cliclick, ffmpeg, and Screen Recording + Accessibility
# permission for the terminal. Captures only the demo window's region.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -x "$HERE/winid" ] || swiftc -O -o "$HERE/winid" "$HERE/winid.swift"
source "$HERE/ui.sh"
osascript -e 'tell application "System Events" to tell (first process whose name is "vaaradhi")' \
  -e 'set position of window 1 to {36, 40}' -e 'set size of window 1 to {1440, 880}' -e 'end tell'
OUT="${1:-$O/demo.mp4}"
ffmpeg -hide_banner -loglevel error -y -f avfoundation -capture_cursor 1 -framerate 30 -i "${SCREEN:-2}:none" \
  -vf "crop=2880:1760:72:80,scale=1440:-2" -c:v libx264 -preset veryfast -crf 20 -pix_fmt yuv420p "$OUT" & FF=$!
sleep 2; bash "$HERE/scenes.sh"; sleep 1
kill -INT $FF; wait $FF || true
echo "wrote $OUT: check every frame for non-demo content before publishing"
