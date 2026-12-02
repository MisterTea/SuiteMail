#!/usr/bin/env bash
# Exercises .github/scripts/retry.sh without network access.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
retry="${script_dir}/retry.sh"
repo_root="$(cd "${script_dir}/../.." && pwd)"

failures=0
tmpdirs=()

cleanup() {
  if [[ ${#tmpdirs[@]} -gt 0 ]]; then
    rm -rf "${tmpdirs[@]}"
  fi
}
trap cleanup EXIT

make_tmp() {
  local dir
  dir="$(mktemp -d)"
  tmpdirs+=("$dir")
  printf '%s\n' "$dir"
}

assert_eq() {
  local got="$1" expected="$2" label="$3"
  if [[ "$got" != "$expected" ]]; then
    echo "FAIL ${label}: expected [${expected}] got [${got}]" >&2
    failures=$((failures + 1))
  else
    echo "ok   ${label}"
  fi
}

run_retry() {
  local attempts="$1" delay="$2"
  shift 2
  run_status=0
  run_output="$(RETRY_ATTEMPTS="$attempts" RETRY_DELAY_SECONDS="$delay" bash "$retry" "$@" 2>&1)" || run_status=$?
}

# Success on the first attempt prints nothing and does not sleep.
sleep_bin="$(make_tmp)"
sleep_log="${sleep_bin}/sleep.log"
cat > "${sleep_bin}/sleep" << 'EOF'
#!/usr/bin/env bash
printf '%s\n' "$1" >> "${SLEEP_LOG:?}"
EOF
chmod +x "${sleep_bin}/sleep"

run_status=0
run_output="$(
  SLEEP_LOG="$sleep_log" PATH="${sleep_bin}:$PATH" \
    RETRY_ATTEMPTS=3 RETRY_DELAY_SECONDS=10 \
    bash "$retry" echo "hello world" 2>&1
)" || run_status=$?
assert_eq "$run_status" "0" "success exit"
assert_eq "$run_output" "hello world" "success stdout"
if [[ -e "$sleep_log" ]]; then
  echo "FAIL success should not sleep" >&2
  failures=$((failures + 1))
else
  echo "ok   success does not sleep"
fi

# Two failures, then success. Backoff doubles: 10s, then 20s.
count_dir="$(make_tmp)"
count_file="${count_dir}/count"
printf '0\n' > "$count_file"
: > "$sleep_log"
run_status=0
run_output="$(
  SLEEP_LOG="$sleep_log" PATH="${sleep_bin}:$PATH" \
    RETRY_ATTEMPTS=3 RETRY_DELAY_SECONDS=10 \
    bash "$retry" bash -c 'n=$(cat "$1"); n=$((n + 1)); printf "%s\n" "$n" > "$1"; test "$n" -ge 3' _ "$count_file" 2>&1
)" || run_status=$?
assert_eq "$run_status" "0" "recovers on third attempt"
assert_eq "$(cat "$count_file")" "3" "runs all three attempts"
assert_eq "$(cat "$sleep_log")" $'10\n20' "backoff doubles"
if [[ "$run_output" != *"Attempt 1/3 failed with exit 1; retrying in 10s"* ]] \
  || [[ "$run_output" != *"Attempt 2/3 failed with exit 1; retrying in 20s"* ]]; then
  echo "FAIL missing retry warnings: ${run_output}" >&2
  failures=$((failures + 1))
else
  echo "ok   retry warnings"
fi

# Exhausted retries keep the command's exit status.
run_retry 3 0 bash -c 'exit 9'
assert_eq "$run_status" "9" "exhausted exit status"
if [[ "$run_output" != *"::error::Command failed after 3 attempts (exit 9)"* ]]; then
  echo "FAIL missing final error annotation: ${run_output}" >&2
  failures=$((failures + 1))
else
  echo "ok   final error annotation"
fi

# A single allowed attempt does not sleep.
: > "$sleep_log"
run_status=0
run_output="$(
  SLEEP_LOG="$sleep_log" PATH="${sleep_bin}:$PATH" \
    RETRY_ATTEMPTS=1 RETRY_DELAY_SECONDS=10 \
    bash "$retry" bash -c 'exit 4' 2>&1
)" || run_status=$?
assert_eq "$run_status" "4" "single attempt exit"
if [[ -s "$sleep_log" ]]; then
  echo "FAIL single attempt slept: $(cat "$sleep_log")" >&2
  failures=$((failures + 1))
else
  echo "ok   single attempt does not sleep"
fi

# Cancellation is not retried.
: > "$sleep_log"
run_status=0
run_output="$(
  SLEEP_LOG="$sleep_log" PATH="${sleep_bin}:$PATH" \
    RETRY_ATTEMPTS=3 RETRY_DELAY_SECONDS=10 \
    bash "$retry" bash -c 'exit 130' 2>&1
)" || run_status=$?
assert_eq "$run_status" "130" "interrupt is not retried"
if [[ -s "$sleep_log" ]]; then
  echo "FAIL interrupt was retried" >&2
  failures=$((failures + 1))
else
  echo "ok   interrupt does not sleep"
fi

run_status=0
RETRY_ATTEMPTS=3 RETRY_DELAY_SECONDS=0 bash "$retry" bash -c 'exit 143' >/dev/null 2>&1 || run_status=$?
assert_eq "$run_status" "143" "terminate is not retried"

# Bad configuration fails before running the command.
run_status=0
run_output="$(RETRY_ATTEMPTS=0 RETRY_DELAY_SECONDS=0 bash "$retry" echo nope 2>&1)" || run_status=$?
assert_eq "$run_status" "2" "zero attempts rejected"
assert_eq "$run_output" "RETRY_ATTEMPTS must be a positive integer, got: 0" "zero attempts message"
if [[ "$run_output" == *nope* ]]; then
  echo "FAIL invalid attempts still ran the command" >&2
  failures=$((failures + 1))
fi

run_status=0
RETRY_ATTEMPTS=3 RETRY_DELAY_SECONDS=-1 bash "$retry" echo nope >/dev/null 2>&1 || run_status=$?
assert_eq "$run_status" "2" "negative delay rejected"

run_status=0
bash "$retry" >/dev/null 2>&1 || run_status=$?
assert_eq "$run_status" "2" "missing command rejected"

# Arguments with spaces reach the command unchanged.
# shellcheck disable=SC2016 # $1 belongs to the child bash, not this script.
run_retry 1 0 bash -c 'printf "%s" "$1"' _ "hello world"
assert_eq "$run_status" "0" "spaced args exit"
assert_eq "$run_output" "hello world" "spaced args preserved"

# The pre-checkout apt bootstrap cannot see this script. Run that inlined loop
# with the same shell flags GitHub uses, and a stub apt-get.
bootstrap_script="$(awk '
  /name: Bootstrap container action runtime/ { in_step = 1 }
  in_step && /run: \|/ { in_run = 1; next }
  in_run && /^      - / { exit }
  in_run {
    sub(/^          /, "")
    print
  }
' "${repo_root}/.github/workflows/ci.yml")"
if [[ "$bootstrap_script" != *'attempts=3'* || "$bootstrap_script" != *'delay=10'* ]]; then
  echo "FAIL bootstrap loop drifted from retry.sh defaults" >&2
  printf '%s\n' "$bootstrap_script" >&2
  failures=$((failures + 1))
else
  echo "ok   bootstrap loop matches default policy"
fi

apt_bin="$(make_tmp)"
apt_log="${apt_bin}/apt.log"
cat > "${apt_bin}/apt-get" << 'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${APT_LOG:?}"
if [[ "$1" == "update" ]]; then
  count="$(cat "${APT_COUNT:?}")"
  count=$((count + 1))
  printf '%s\n' "$count" > "${APT_COUNT:?}"
  if [[ "$count" -lt 3 ]]; then
    exit "${APT_UPDATE_STATUS:?}"
  fi
fi
exit 0
EOF
chmod +x "${apt_bin}/apt-get"
apt_count="${apt_bin}/count"
: > "$sleep_log"
printf '0\n' > "$apt_count"
run_status=0
run_output="$(
  APT_LOG="$apt_log" APT_COUNT="$apt_count" APT_UPDATE_STATUS=7 \
    SLEEP_LOG="$sleep_log" PATH="${apt_bin}:${sleep_bin}:$PATH" \
    bash -eo pipefail -c "$bootstrap_script" 2>&1
)" || run_status=$?
assert_eq "$run_status" "0" "bootstrap recovers on third attempt"
assert_eq "$(cat "$apt_count")" "3" "bootstrap retries apt-get update"
assert_eq "$(cat "$sleep_log")" $'10\n20' "bootstrap backoff doubles"
if [[ "$run_output" != *"retrying in 10s"* || "$run_output" != *"retrying in 20s"* ]]; then
  echo "FAIL bootstrap warnings missing: ${run_output}" >&2
  failures=$((failures + 1))
else
  echo "ok   bootstrap warnings"
fi

# Re-run the real bootstrap with an apt-get that never succeeds.
cat > "${apt_bin}/apt-get" << 'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${APT_LOG:?}"
if [[ "$1" == "update" ]]; then
  exit "${APT_UPDATE_STATUS:?}"
fi
exit 0
EOF
chmod +x "${apt_bin}/apt-get"
: > "$sleep_log"
: > "$apt_log"
run_status=0
run_output="$(
  APT_LOG="$apt_log" APT_UPDATE_STATUS=8 \
    SLEEP_LOG="$sleep_log" PATH="${apt_bin}:${sleep_bin}:$PATH" \
    bash -eo pipefail -c "$bootstrap_script" 2>&1
)" || run_status=$?
assert_eq "$run_status" "8" "bootstrap keeps the apt-get exit status"
assert_eq "$(cat "$sleep_log")" $'10\n20' "bootstrap sleeps only between attempts"
if [[ "$run_output" != *"::error::Command failed after 3 attempts (exit 8)"* ]]; then
  echo "FAIL bootstrap final error missing: ${run_output}" >&2
  failures=$((failures + 1))
else
  echo "ok   bootstrap final error"
fi

cat > "${apt_bin}/apt-get" << 'EOF'
#!/usr/bin/env bash
exit 130
EOF
chmod +x "${apt_bin}/apt-get"
: > "$sleep_log"
run_status=0
PATH="${apt_bin}:${sleep_bin}:$PATH" SLEEP_LOG="$sleep_log" \
  bash -eo pipefail -c "$bootstrap_script" >/dev/null 2>&1 || run_status=$?
assert_eq "$run_status" "130" "bootstrap does not retry cancellation"
if [[ -s "$sleep_log" ]]; then
  echo "FAIL bootstrap cancellation slept" >&2
  failures=$((failures + 1))
else
  echo "ok   bootstrap cancellation does not sleep"
fi

# Compile, test, package, and publish commands stay outside the helper.
if grep -n "retry.sh" "${repo_root}/.github/workflows/"*.yml \
  | grep -E 'cargo test|tsc --noEmit|npm test|npm run test|napi build|electron-builder|xcodebuild|npm run build|gh release'; then
  echo "FAIL a build or test command is wrapped in retry.sh" >&2
  failures=$((failures + 1))
else
  echo "ok   build and test commands are not retried"
fi

if [[ "$failures" -ne 0 ]]; then
  echo "${failures} failure(s)" >&2
  exit 1
fi

echo "retry helper checks passed"
