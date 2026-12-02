#!/usr/bin/env bash
# Retry a command inside the current job.
#
# GitHub sends a failure email for every failed workflow attempt, and those
# emails cannot be limited to the final attempt. Network steps retry here so a
# transient download error can still finish green. Callers should wrap
# downloads only. Compile, test, package, and publish commands stay unwrapped,
# so a real build error fails on the first attempt.
#
# Usage:
#   bash .github/scripts/retry.sh <command> [args...]
#
# Environment:
#   RETRY_ATTEMPTS       total attempts (default 3)
#   RETRY_DELAY_SECONDS  initial pause after a failure (default 10); doubles
#                        after each failed attempt
#
# Windows runners default to PowerShell. Steps that call this script must set
# `shell: bash` (Git Bash is installed on GitHub-hosted Windows runners).
#
# ci.yml's "Bootstrap container action runtime" step cannot call this file: it
# runs before checkout, on an image with no Node. That step inlines the same
# 3-attempt, 10-second doubling policy.

set -u

if [[ $# -lt 1 ]]; then
  echo "usage: retry.sh <command> [args...]" >&2
  exit 2
fi

attempts="${RETRY_ATTEMPTS:-3}"
delay="${RETRY_DELAY_SECONDS:-10}"

if [[ ! "$attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "RETRY_ATTEMPTS must be a positive integer, got: ${attempts}" >&2
  exit 2
fi

if [[ ! "$delay" =~ ^[0-9]+$ ]]; then
  echo "RETRY_DELAY_SECONDS must be a non-negative integer, got: ${delay}" >&2
  exit 2
fi

# Force base 10 so a value like 08 is not parsed as octal when the delay doubles.
attempts=$((10#$attempts))
delay=$((10#$delay))

attempt=1
while true; do
  "$@"
  status=$?
  if [[ "$status" -eq 0 ]]; then
    exit 0
  fi

  # The runner sends these when the job is cancelled. Retrying would ignore it.
  if [[ "$status" -eq 130 || "$status" -eq 143 ]]; then
    exit "$status"
  fi

  if [[ "$attempt" -ge "$attempts" ]]; then
    echo "::error::Command failed after ${attempts} attempts (exit ${status})" >&2
    exit "$status"
  fi

  echo "::warning::Attempt ${attempt}/${attempts} failed with exit ${status}; retrying in ${delay}s" >&2
  sleep "$delay" || {
    sleep_status=$?
    if [[ "$sleep_status" -eq 130 || "$sleep_status" -eq 143 ]]; then
      exit "$sleep_status"
    fi
  }
  attempt=$((attempt + 1))
  delay=$((delay * 2))
done
