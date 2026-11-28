#!/usr/bin/env bash
# Exercise the Archive / Mark as read / Reply notification actions in the iOS Simulator.
#
# simctl cannot tap notification buttons, so this drives the real handler through the DEBUG hook
# (-SuiteMailDebugNotificationAction): the app waits for a delivered NEW_MAIL notification (posted with
# `simctl push`, whose aps.category is NEW_MAIL) and feeds it through the same code a button tap uses.
#
# Usage (from the repo root, after the simulator app has been built, e.g. by `npm run ios:test-bg`):
#   npm run ios:test-actions -- [--app path/to/App.app] [--udid <udid>] [--timeout <sec>]
#
# Scenarios (each prints PASS/FAIL):
#   foreground  app in the foreground  -> shared JS handler runs it, JS reports the outcome back to native
#   background  app in the background  -> native handler runs it (no web view), outcome + quiet feedback
#   queued      IMAP/sandbox account   -> native cannot run it: stays pending, then the app's JS drains it
#   failed      Gmail account, no token (unsigned simulator build has no Keychain) -> "Couldn't ..." feedback
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
BUNDLE_ID="com.suitemail.app"
APP_PATH="$ROOT/ios/DerivedData/Build/Products/Debug-iphonesimulator/App.app"
PAYLOAD="$ROOT/ios/test-payloads/new-mail.apns"
UDID=""
WAIT=14
while [[ $# -gt 0 ]]; do
  case "$1" in
    --app) APP_PATH="$2"; shift 2 ;;
    --udid) UDID="$2"; shift 2 ;;
    --timeout) WAIT="$2"; shift 2 ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ -d "$APP_PATH" ]] || { echo "error: $APP_PATH not found (build the simulator app first)" >&2; exit 2; }
if [[ -z "$UDID" ]]; then
  UDID="$(xcrun simctl list devices booted | grep -Eo '[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}' | head -1)"
fi
[[ -n "$UDID" ]] || { echo "error: no booted simulator; boot one or pass --udid" >&2; exit 2; }

OUT="$(mktemp -d /tmp/suitemail-ios-test-actions.XXXXXX)"
LOG_PID=""
trap '[[ -n "$LOG_PID" ]] && kill "$LOG_PID" 2>/dev/null' EXIT
FAILS=0
check() { # check <description> <log file> <fixed string>
  if grep -qF -- "$3" "$2"; then echo "  PASS  $1"; else echo "  FAIL  $1 (missing: $3)"; FAILS=$((FAILS + 1)); fi
}

echo "==> Installing $APP_PATH on $UDID"
xcrun simctl install "$UDID" "$APP_PATH" || exit 1
xcrun simctl privacy "$UDID" grant notifications "$BUNDLE_ID" >/dev/null 2>&1 || true

# Fixture accounts the handlers look up: a sandbox account (not Gmail, so native cannot run its actions) and a
# Gmail account the unsigned simulator has no token for. Inserted straight into the app's SQLite file.
ensure_fixtures() {
  xcrun simctl launch "$UDID" "$BUNDLE_ID" >/dev/null && sleep 8
  xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
  local db
  db="$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data)/Library/Application Support/Mail/suitemail.db"
  [[ -f "$db" ]] || { echo "error: app database not created at $db" >&2; exit 1; }
  sqlite3 "$db" "INSERT OR IGNORE INTO accounts (id, email, provider, is_active) VALUES
    ('suitemail-sandbox', 'you@sandbox.test', 'sandbox', 1),
    ('actions-gmail', 'actions-test@example.com', 'gmail_api', 1);"
}
echo "==> Preparing fixture accounts"
ensure_fixtures

payload_for() { # payload_for <accountId> <threadId> -> file
  local file="$OUT/payload-$1.apns"
  python3 - "$PAYLOAD" "$1" "$2" >"$file" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))
account, thread = sys.argv[2], sys.argv[3]
p["aps"]["category"] = "NEW_MAIL"
p["accountId"] = account
p["threadId"] = thread
p["cap_extra"]["accountId"] = account
p["cap_extra"]["threadId"] = thread
json.dump(p, sys.stdout)
PY
  echo "$file"
}

pending_file() {
  local data
  data="$(xcrun simctl get_app_container "$UDID" "$BUNDLE_ID" data 2>/dev/null)"
  echo "$data/Library/Application Support/NotificationActions/pending.json"
}

run_scenario() { # run_scenario <name> <account> <mode fg|bg> <actions>
  local name="$1" account="$2" mode="$3" actions="$4"
  local log="$OUT/$name.log"
  echo "==> Scenario: $name (account $account, $mode, actions $actions)"
  xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
  rm -f "$(pending_file)"
  : >"$log"
  xcrun simctl spawn "$UDID" log stream --style compact --predicate 'eventMessage CONTAINS "SuiteMail notification action" OR eventMessage CONTAINS "SuiteMail debug"' >"$log" 2>/dev/null &
  LOG_PID=$!
  sleep 1
  local extra=()
  [[ "$mode" == "bg" ]] && extra=(-SuiteMailDebugNotificationAfterBackground 2)
  xcrun simctl launch "$UDID" "$BUNDLE_ID" -SuiteMailDebugNotificationAction "$actions" -SuiteMailDebugNotificationReply "Sounds good, thanks!" ${extra[@]+"${extra[@]}"} >/dev/null
  sleep 6
  xcrun simctl push "$UDID" "$BUNDLE_ID" "$(payload_for "$account" "thread-$name")" >/dev/null
  if [[ "$mode" == "bg" ]]; then
    sleep 2
    xcrun simctl launch "$UDID" com.apple.Preferences >/dev/null 2>&1
  fi
  sleep "$WAIT"
  xcrun simctl io "$UDID" screenshot "$OUT/$name.png" >/dev/null 2>&1 || true
  kill "$LOG_PID" 2>/dev/null; wait "$LOG_PID" 2>/dev/null; LOG_PID=""
}

# 1. Foreground: JS handler.
run_scenario foreground suitemail-sandbox fg "archive,mark_read,reply"
check "archive routed to the JS handler" "$OUT/foreground.log" "SuiteMail notification action archive thread=thread-foreground account=suitemail-sandbox foreground=1"
check "mark_read routed to the JS handler" "$OUT/foreground.log" "SuiteMail notification action mark_read thread=thread-foreground"
check "reply routed to the JS handler" "$OUT/foreground.log" "SuiteMail notification action reply thread=thread-foreground"
check "JS reported an outcome back to native" "$OUT/foreground.log" "via=js"

# 2. Background, IMAP/sandbox account: native cannot run it, keeps it pending, quiet "Will ... when online" feedback.
run_scenario queued suitemail-sandbox bg "archive,mark_read,reply"
check "archive ran in the native handler (app backgrounded)" "$OUT/queued.log" "action archive thread=thread-queued account=suitemail-sandbox foreground=0"
check "archive queued natively" "$OUT/queued.log" "SuiteMail notification action archive outcome=queued via=native"
check "reply queued natively" "$OUT/queued.log" "SuiteMail notification action reply outcome=queued via=native"
check "quiet 'Will archive when online' feedback posted" "$OUT/queued.log" "feedback posted: Will archive when online"
PENDING="$(pending_file)"
if [[ -f "$PENDING" ]] && [[ "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$PENDING")" == "3" ]]; then
  echo "  PASS  3 actions persisted in pending.json (survive app termination)"
else
  echo "  FAIL  expected 3 persisted pending actions in $PENDING"; FAILS=$((FAILS + 1))
fi
# The app is then opened normally: its JS drains the pending actions and reports back.
: >"$OUT/drain.log"
xcrun simctl spawn "$UDID" log stream --style compact --predicate 'eventMessage CONTAINS "SuiteMail notification action"' >"$OUT/drain.log" 2>/dev/null &
LOG_PID=$!
sleep 1
xcrun simctl terminate "$UDID" "$BUNDLE_ID" >/dev/null 2>&1 || true
xcrun simctl launch "$UDID" "$BUNDLE_ID" >/dev/null
sleep 12
kill "$LOG_PID" 2>/dev/null; wait "$LOG_PID" 2>/dev/null; LOG_PID=""
check "JS drained the pending actions on the next launch" "$OUT/drain.log" "via=js"
if [[ ! -s "$PENDING" ]] || [[ "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$PENDING")" == "0" ]]; then
  echo "  PASS  pending.json emptied after the JS acknowledgements"
else
  echo "  FAIL  pending actions still present after the app opened"; FAILS=$((FAILS + 1))
fi

# 3. Background, Gmail account without a usable token: honest failure feedback.
run_scenario failed actions-gmail bg "archive,reply"
check "archive failed natively" "$OUT/failed.log" "SuiteMail notification action archive outcome=failed via=native"
check "reply failed natively" "$OUT/failed.log" "SuiteMail notification action reply outcome=failed via=native"
check "'Couldn't archive' feedback posted" "$OUT/failed.log" "feedback posted: Couldn't archive"

echo
echo "Artifacts (logs, screenshots): $OUT"
if [[ "$FAILS" -gt 0 ]]; then echo "$FAILS check(s) failed"; exit 1; fi
echo "All notification action checks passed"
