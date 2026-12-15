#!/usr/bin/env bash
# Generate a build manifest for the static site and verify the live GitHub Pages
# deployment against it.
#
# Why this exists:
#   GitHub Pages deployments occasionally finish with "Reported success!" while
#   one or more origin nodes serve corrupted 0-byte files (especially for
#   `Accept-Encoding: gzip` responses, with `content-length: 0` and no
#   `content-encoding` header). Because `actions/deploy-pages` only checks the
#   Pages API status, the workflow silently passes while the live site is broken.
#
# Usage:
#   # 1) Generate a base64-encoded manifest from the build output directory:
#   bash .github/scripts/verify-pages.sh --generate-manifest landing/dist
#
#   # 2) Verify the live site against the manifest:
#   PAGES_URL=https://mail.suiteleaf.app/ PAGES_MANIFEST_B64=... \
#     bash .github/scripts/verify-pages.sh
#
# Environment (verify mode):
#   PAGES_URL                   Live site base URL (required)
#   PAGES_MANIFEST_B64          Base64-encoded manifest lines (required unless
#                               PAGES_MANIFEST_FILE is set)
#   PAGES_MANIFEST_FILE         Path to a plain-text manifest file (optional)
#   VERIFY_POLL_ATTEMPTS        Max verification rounds per deploy attempt
#                               (default: 6)
#   VERIFY_POLL_DELAY_SECONDS   Pause between failed verification rounds
#                               (default: 5)
#   VERIFY_CURL_MAX_TIME        Per-request curl timeout in seconds (default: 20)

set -euo pipefail

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

file_size() {
  wc -c < "$1" | tr -d '[:space:]'
}

decode_base64() {
  if base64 -d </dev/null >/dev/null 2>&1; then
    base64 -d
  else
    base64 -D
  fi
}

generate_manifest() {
  local dist_dir="${1:?dist directory required}"
  if [[ ! -d "$dist_dir" ]]; then
    echo "dist directory not found: ${dist_dir}" >&2
    exit 1
  fi

  local manifest_lines=()
  local file rel url_path size sha
  while IFS= read -r file; do
    rel="${file#"${dist_dir}"/}"
    if [[ "$rel" == "index.html" ]]; then
      url_path="/"
    elif [[ "$rel" == */index.html ]]; then
      url_path="/${rel%index.html}"
    else
      url_path="/${rel}"
    fi

    size="$(file_size "$file")"
    if [[ "$size" -eq 0 ]]; then
      echo "Refusing to manifest 0-byte built file: ${file}" >&2
      exit 1
    fi
    sha="$(file_sha256 "$file")"
    manifest_lines+=("${sha} ${size} ${url_path}")
  done < <(
    find "$dist_dir" -type f \( \
      -name '*.html' -o \
      -name '*.css' -o \
      -name '*.js' -o \
      -name '*.svg' -o \
      -name '*.json' -o \
      -name '*.xml' -o \
      -name '*.txt' -o \
      -name 'icon.png' \
    \) | LC_ALL=C sort
  )

  if [[ ${#manifest_lines[@]} -eq 0 ]]; then
    echo "No verifiable site files found in ${dist_dir}" >&2
    exit 1
  fi

  printf '%s\n' "${manifest_lines[@]}" | base64 | tr -d '\n'
  printf '\n'
}

if [[ "${1:-}" == "--generate-manifest" ]]; then
  if [[ $# -ne 2 ]]; then
    echo "usage: verify-pages.sh --generate-manifest <dist_dir>" >&2
    exit 2
  fi
  generate_manifest "$2"
  exit 0
fi

if [[ $# -ne 0 ]]; then
  echo "unexpected arguments: $*" >&2
  exit 2
fi

base_url="${PAGES_URL:-}"
if [[ -z "$base_url" ]]; then
  echo "::error::PAGES_URL is required" >&2
  exit 2
fi
base_url="${base_url%/}"

poll_attempts="${VERIFY_POLL_ATTEMPTS:-6}"
poll_delay="${VERIFY_POLL_DELAY_SECONDS:-5}"
curl_max_time="${VERIFY_CURL_MAX_TIME:-20}"

if [[ ! "$poll_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "VERIFY_POLL_ATTEMPTS must be a positive integer, got: ${poll_attempts}" >&2
  exit 2
fi
if [[ ! "$poll_delay" =~ ^[0-9]+$ ]]; then
  echo "VERIFY_POLL_DELAY_SECONDS must be a non-negative integer, got: ${poll_delay}" >&2
  exit 2
fi
if [[ ! "$curl_max_time" =~ ^[1-9][0-9]*$ ]]; then
  echo "VERIFY_CURL_MAX_TIME must be a positive integer, got: ${curl_max_time}" >&2
  exit 2
fi

poll_attempts=$((10#$poll_attempts))
poll_delay=$((10#$poll_delay))
curl_max_time=$((10#$curl_max_time))

tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

manifest_path="${tmp_dir}/manifest.txt"
if [[ -n "${PAGES_MANIFEST_FILE:-}" ]]; then
  if [[ ! -f "$PAGES_MANIFEST_FILE" ]]; then
    echo "::error::PAGES_MANIFEST_FILE not found: ${PAGES_MANIFEST_FILE}" >&2
    exit 2
  fi
  cp "$PAGES_MANIFEST_FILE" "$manifest_path"
elif [[ -n "${PAGES_MANIFEST_B64:-}" ]]; then
  printf '%s' "$PAGES_MANIFEST_B64" | decode_base64 > "$manifest_path"
else
  echo "::error::PAGES_MANIFEST_B64 or PAGES_MANIFEST_FILE is required" >&2
  exit 2
fi

if [[ ! -s "$manifest_path" ]]; then
  echo "::error::Manifest is empty" >&2
  exit 2
fi

header_value() {
  local header_file="$1"
  local header_name="$2"
  tr -d '\r' < "$header_file" | awk -v name="$header_name" '
    index(tolower($0), tolower(name) ":") == 1 {
      val = substr($0, length(name) + 2)
      sub(/^[ \t]+/, "", val)
      sub(/[ \t]+$/, "", val)
      last = val
    }
    END { print last }
  '
}

format_diag_headers() {
  local header_file="$1"
  local etag last_mod cl ce xcache req_id
  etag="$(header_value "$header_file" "etag")"
  last_mod="$(header_value "$header_file" "last-modified")"
  cl="$(header_value "$header_file" "content-length")"
  ce="$(header_value "$header_file" "content-encoding")"
  xcache="$(header_value "$header_file" "x-cache")"
  req_id="$(header_value "$header_file" "x-github-request-id")"
  printf 'etag=%s last-modified="%s" content-length=%s content-encoding=%s x-cache=%s req=%s' \
    "${etag:-<none>}" "${last_mod:-<none>}" "${cl:-<none>}" "${ce:-<none>}" "${xcache:-<none>}" "${req_id:-<none>}"
}

check_one_variant() {
  local url_path="$1"
  local expected_sha="$2"
  local expected_size="$3"
  local encoding="$4"

  local hdr_file="${tmp_dir}/headers.txt"
  local raw_file="${tmp_dir}/raw.bin"
  local plain_file="${tmp_dir}/plain.bin"
  local full_url="${base_url}${url_path}"
  local http_code curl_status=0

  http_code="$(
    curl -sS \
      --max-time "$curl_max_time" \
      -H "Accept-Encoding: ${encoding}" \
      -D "$hdr_file" \
      -o "$raw_file" \
      -w '%{http_code}' \
      "$full_url"
  )" || curl_status=$?

  if [[ "$curl_status" -ne 0 ]]; then
    echo "FAIL [${encoding}] ${url_path}: curl failed (exit ${curl_status})" >&2
    return 1
  fi

  local diag
  diag="$(format_diag_headers "$hdr_file")"

  if [[ "$http_code" != "200" ]]; then
    echo "FAIL [${encoding}] ${url_path}: HTTP ${http_code} (${diag})" >&2
    return 1
  fi

  local raw_size
  raw_size="$(file_size "$raw_file")"
  if [[ "$raw_size" -eq 0 ]]; then
    echo "FAIL [${encoding}] ${url_path}: empty 0-byte body (expected ${expected_size} bytes; ${diag})" >&2
    return 2
  fi

  local content_encoding
  content_encoding="$(header_value "$hdr_file" "content-encoding" | tr '[:upper:]' '[:lower:]')"
  if [[ "$content_encoding" == *"gzip"* ]]; then
    if ! gzip -dc "$raw_file" > "$plain_file" 2>/dev/null; then
      echo "FAIL [${encoding}] ${url_path}: invalid/truncated gzip payload (${raw_size} raw bytes; ${diag})" >&2
      return 1
    fi
  elif [[ -n "$content_encoding" && "$content_encoding" != "identity" ]]; then
    echo "FAIL [${encoding}] ${url_path}: unexpected content-encoding '${content_encoding}' (${diag})" >&2
    return 1
  else
    cp "$raw_file" "$plain_file"
  fi

  local actual_size actual_sha
  actual_size="$(file_size "$plain_file")"
  actual_sha="$(file_sha256 "$plain_file")"

  if [[ "$actual_size" != "$expected_size" || "$actual_sha" != "$expected_sha" ]]; then
    echo "FAIL [${encoding}] ${url_path}: content mismatch (got ${actual_size} bytes sha=${actual_sha:0:12}, expected ${expected_size} bytes sha=${expected_sha:0:12}; ${diag})" >&2
    return 1
  fi

  return 0
}

verify_round() {
  local round_failures=0
  local zero_byte_failures=0
  local checked=0
  local expected_sha expected_size url_path status

  while IFS=' ' read -r expected_sha expected_size url_path; do
    [[ -z "$expected_sha" ]] && continue
    if [[ -z "$expected_size" || -z "$url_path" ]]; then
      echo "::error::Malformed manifest line: ${expected_sha} ${expected_size} ${url_path}" >&2
      return 3
    fi

    checked=$((checked + 1))

    for encoding in gzip identity; do
      status=0
      check_one_variant "$url_path" "$expected_sha" "$expected_size" "$encoding" || status=$?
      if [[ "$status" -ne 0 ]]; then
        round_failures=$((round_failures + 1))
        if [[ "$status" -eq 2 ]]; then
          zero_byte_failures=$((zero_byte_failures + 1))
        fi
      fi
    done
  done < "$manifest_path"

  if [[ "$checked" -eq 0 ]]; then
    echo "::error::Manifest contained no entries" >&2
    return 3
  fi

  if [[ "$round_failures" -eq 0 ]]; then
    echo "Verified ${checked} files (gzip + identity) on ${base_url}"
    return 0
  fi

  if [[ "$zero_byte_failures" -eq "$round_failures" ]]; then
    return 2
  fi
  return 1
}

consecutive_zero_byte_rounds=0
attempt=1
while true; do
  echo "Verifying ${base_url} (poll ${attempt}/${poll_attempts})..."
  round_status=0
  verify_round || round_status=$?

  if [[ "$round_status" -eq 0 ]]; then
    exit 0
  fi

  if [[ "$round_status" -eq 3 ]]; then
    exit 2
  fi

  if [[ "$round_status" -eq 2 ]]; then
    consecutive_zero_byte_rounds=$((consecutive_zero_byte_rounds + 1))
  else
    consecutive_zero_byte_rounds=0
  fi

  if [[ "$attempt" -ge "$poll_attempts" ]]; then
    echo "::error::Live site verification failed on ${base_url} after ${poll_attempts} poll(s)" >&2
    exit 1
  fi

  # Two consecutive polls hitting only 0-byte HTTP 200 responses means a
  # corrupted Pages origin file is cached in Fastly; waiting out the rest of
  # the propagation window will not clear a 600s cache entry, so fail early
  # and let the workflow trigger a fresh deploy.
  if [[ "$consecutive_zero_byte_rounds" -ge 2 ]]; then
    echo "::error::Persistent 0-byte HTTP 200 responses on ${base_url}; aborting verification so deploy can retry" >&2
    exit 1
  fi

  echo "::warning::Verification poll ${attempt}/${poll_attempts} failed; rechecking in ${poll_delay}s" >&2
  sleep "$poll_delay"
  attempt=$((attempt + 1))
done
