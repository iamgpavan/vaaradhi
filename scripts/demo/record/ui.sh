#!/bin/bash
# Drive the demo window. Coordinates are window points (as in a 1440-wide shot).
OX=36; OY=40; HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; O="${SHOTS:-$HERE/out}"; mkdir -p "$O"
WID=$("$HERE/winid" vaaradhi | sort -k5 -n -r | awk 'NR==1{print $1}')
front() { osascript -e 'tell application "System Events" to set frontmost of (first process whose name is "vaaradhi") to true'; }
click() { front; cliclick -e 200 "m:$((OX+$1)),$((OY+$2))" "c:$((OX+$1)),$((OY+$2))"; sleep "${3:-0.6}"; }
dbl() { front; cliclick "dc:$((OX+$1)),$((OY+$2))"; sleep "${3:-0.6}"; }
rclick() { front; cliclick "rc:$((OX+$1)),$((OY+$2))"; sleep 0.6; }
type() { front; cliclick -w 25 "t:$1"; sleep 0.3; }
key() { front; osascript -e "tell application \"System Events\" to $1"; sleep "${2:-0.5}"; }
shot() { screencapture -l "$WID" -o -x "$O/$1.png"; sips -Z 1440 "$O/$1.png" --out "$O/view.png" >/dev/null; }
# fill_form NAME GROUP ENV_X HOST PORT DB USER PASS  (form already open, engine picked)
fill_form() {
  click 773 284; type "$1"; click 773 326; type "$2"
  click 727 467; type "$4"; dbl 965 467; type "$5"
  [ -n "$6" ] && { click 773 509; type "$6"; }
  [ -n "$7" ] && { click 773 551; type "$7"; }
  click 773 593; type "$8"; click 773 635 1; click 560 678 0.8; click "$3" 353
}
