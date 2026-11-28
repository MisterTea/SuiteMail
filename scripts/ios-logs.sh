#!/usr/bin/env bash
# Read SuiteMail iOS app logs (JS console + native) on this Mac.
#
#   npm run logs:ios-mac                 # live stream from the Designed-for-iPad app on this Mac
#   npm run logs:ios-sim                 # live stream from the booted Simulator
#   npm run logs:ios-mac -- --last 30m   # print history instead of streaming
#   npm run logs:ios-mac -- --file       # print the rotating log file (Library/Logs/suitemail.log)
#   ... -- --category sync               # only one category (sync, gmail, quota, notifications, background, app, ...)
#   ... -- --debug                       # include debug-level entries
#
# All entries use subsystem com.suitemail.app. Tokens, auth headers and mail bodies are redacted in the app.
set -euo pipefail

TARGET="${1:-mac}"; shift || true
MODE=stream; LAST=""; CATEGORY=""; LEVEL=info
while [[ $# -gt 0 ]]; do
  case "$1" in
    --last) MODE=show; LAST="$2"; shift 2 ;;
    --file) MODE=file; shift ;;
    --category) CATEGORY="$2"; shift 2 ;;
    --debug) LEVEL=debug; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

PREDICATE='subsystem == "com.suitemail.app"'
[[ -n "$CATEGORY" ]] && PREDICATE="$PREDICATE AND category == \"$CATEGORY\""
BUNDLE_IDS=("${IOS_MAC_BUNDLE_ID:-com.suitemail.app}" com.suitemail.app.mac)

log_file() {
  if [[ "$TARGET" == sim ]]; then
    for id in "${BUNDLE_IDS[@]}"; do
      dir=$(xcrun simctl get_app_container booted "$id" data 2>/dev/null) || continue
      echo "$dir/Library/Logs/suitemail.log"; return 0
    done
    echo "SuiteMail is not installed on the booted Simulator." >&2; return 1
  fi
  # Designed-for-iPad apps live in a UUID-named container. macOS protects other apps' containers, so the
  # terminal needs Full Disk Access (System Settings > Privacy & Security) to read the file.
  local found
  found=$(ls -t "$HOME"/Library/Containers/*/Data/Library/Logs/suitemail.log 2>/dev/null | head -1 || true)
  if [[ -z "$found" ]]; then
    echo "No readable suitemail.log under ~/Library/Containers/*/Data/Library/Logs/." >&2
    echo "If the app has run, give your terminal Full Disk Access, or use the os_log stream (no permission needed)." >&2
    return 1
  fi
  echo "$found"
}

LOG=(log); [[ "$TARGET" == sim ]] && LOG=(xcrun simctl spawn booted log)
case "$MODE" in
  stream)
    echo "Streaming SuiteMail logs ($TARGET). File copy: $(log_file 2>/dev/null || echo 'see --file')" >&2
    exec "${LOG[@]}" stream --style compact --level "$LEVEL" --predicate "$PREDICATE" ;;
  show)
    args=(); [[ "$LEVEL" == debug ]] && args=(--debug)
    exec "${LOG[@]}" show --style compact --info ${args[@]+"${args[@]}"} --last "$LAST" --predicate "$PREDICATE" ;;
  file)
    file=$(log_file)
    echo "== $file" >&2
    if [[ ! -e "$file" ]]; then
      echo "No log file yet. Run a build that includes app logging (Nov 28 2026 or later) first." >&2
      exit 1
    fi
    if ! head -c 0 "$file" 2>/dev/null; then
      echo "macOS blocked reading the app container. Give your terminal Full Disk Access" >&2
      echo "(System Settings > Privacy & Security), or use: npm run logs:ios-$TARGET -- --last 1h" >&2
      exit 1
    fi
    for old in "$file.2" "$file.1"; do [[ -f "$old" ]] && cat "$old"; done
    cat "$file" ;;
esac
