#!/usr/bin/env bash
# Exercises .github/scripts/verify-pages.sh against a local stub HTTP server.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
verify="${script_dir}/verify-pages.sh"

failures=0
tmpdirs=()
server_pids=()

cleanup() {
  local pid
  if [[ ${#server_pids[@]} -gt 0 ]]; then
    for pid in "${server_pids[@]}"; do
      kill "$pid" >/dev/null 2>&1 || true
      wait "$pid" >/dev/null 2>&1 || true
    done
  fi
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

assert_contains() {
  local haystack="$1" needle="$2" label="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    echo "FAIL ${label}: expected output to contain [${needle}], got:" >&2
    printf '%s\n' "$haystack" >&2
    failures=$((failures + 1))
  else
    echo "ok   ${label}"
  fi
}

# Build a small fixture dist tree mimicking landing/dist.
dist_dir="$(make_tmp)"
mkdir -p "${dist_dir}/assets" "${dist_dir}/terms"
printf '<!doctype html><title>SuiteMail</title>\n' > "${dist_dir}/index.html"
printf '<!doctype html><title>Terms</title>\n' > "${dist_dir}/terms/index.html"
printf 'body { color: #14171a; margin: 0; }\n' > "${dist_dir}/assets/SiteLayout-test.css"
printf 'console.log("ok");\n' > "${dist_dir}/assets/main-test.js"
printf 'User-agent: *\nAllow: /\n' > "${dist_dir}/robots.txt"
printf '\x89PNG\r\n\x1a\nfake-icon-bytes' > "${dist_dir}/icon.png"

manifest_b64="$(bash "$verify" --generate-manifest "$dist_dir")"
if [[ -z "$manifest_b64" ]]; then
  echo "FAIL --generate-manifest produced empty output" >&2
  failures=$((failures + 1))
else
  echo "ok   --generate-manifest produced base64 manifest"
fi

# Empty dist directory is rejected.
empty_dist="$(make_tmp)"
status=0
out="$(bash "$verify" --generate-manifest "$empty_dist" 2>&1)" || status=$?
assert_eq "$status" "1" "empty dist rejected"
assert_contains "$out" "No verifiable site files found" "empty dist message"

# Zero-byte built file is rejected at manifest generation time.
zero_dist="$(make_tmp)"
: > "${zero_dist}/index.html"
status=0
out="$(bash "$verify" --generate-manifest "$zero_dist" 2>&1)" || status=$?
assert_eq "$status" "1" "zero-byte dist file rejected"
assert_contains "$out" "Refusing to manifest 0-byte built file" "zero-byte dist message"

# Start a programmable local HTTP server to simulate GitHub Pages behaviors.
server_dir="$(make_tmp)"
mode_file="${server_dir}/mode"
count_file="${server_dir}/count"
port_file="${server_dir}/port"
printf 'healthy\n' > "$mode_file"
printf '0\n' > "$count_file"

cat > "${server_dir}/server.py" << 'EOF'
import gzip
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

dist_dir = sys.argv[1]
mode_file = sys.argv[2]
count_file = sys.argv[3]
port_file = sys.argv[4]

def read_mode():
    with open(mode_file, "r", encoding="utf-8") as f:
        return f.read().strip()

def next_count():
    with open(count_file, "r+", encoding="utf-8") as f:
        n = int(f.read().strip() or "0") + 1
        f.seek(0)
        f.write(f"{n}\n")
        f.truncate()
        return n

def resolve_path(url_path):
    if url_path == "/":
        rel = "index.html"
    elif url_path.endswith("/"):
        rel = url_path.lstrip("/") + "index.html"
    else:
        rel = url_path.lstrip("/")
    return os.path.join(dist_dir, rel)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        mode = read_mode()
        accept_enc = (self.headers.get("Accept-Encoding") or "").lower()
        want_gzip = "gzip" in accept_enc
        file_path = resolve_path(self.path)

        if not os.path.isfile(file_path):
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        with open(file_path, "rb") as f:
            data = f.read()

        if mode == "zero_byte_gzip_css" and self.path.endswith(".css") and want_gzip:
            # Exact reproduction of corrupted GitHub Pages origin response.
            self.send_response(200)
            self.send_header("Content-Type", "text/css; charset=utf-8")
            self.send_header("ETag", '"6b1ee70b-0"')
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if mode == "corrupt_gzip_js" and self.path.endswith(".js") and want_gzip:
            bad = b"\x1f\x8b\x08\x00corrupt-gzip-payload"
            self.send_response(200)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(bad)))
            self.end_headers()
            self.wfile.write(bad)
            return

        if mode == "stale_then_fresh" and self.path == "/":
            n = next_count()
            if n <= 2:
                data = b"<!doctype html><title>Old Deploy</title>\n"

        if mode == "missing_terms" and self.path == "/terms/":
            self.send_response(503)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        # Mirror GitHub Pages: gzip text assets, keep small robots.txt and png uncompressed.
        if want_gzip and not file_path.endswith((".png", "robots.txt")):
            body = gzip.compress(data)
            self.send_response(200)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("ETag", 'W/"6b208916-123"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(200)
            self.send_header("ETag", '"6b208916-123"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

server = HTTPServer(("127.0.0.1", 0), Handler)
with open(port_file, "w", encoding="utf-8") as f:
    f.write(f"{server.server_port}\n")
server.serve_forever()
EOF

python3 "${server_dir}/server.py" "$dist_dir" "$mode_file" "$count_file" "$port_file" &
server_pids+=("$!")

for _ in $(seq 1 50); do
  if [[ -s "$port_file" ]]; then
    break
  fi
  sleep 0.1
done
port="$(cat "$port_file")"
base_url="http://127.0.0.1:${port}/"

# 1. Healthy site passes on poll 1.
printf 'healthy\n' > "$mode_file"
status=0
out="$(
  PAGES_URL="$base_url" PAGES_MANIFEST_B64="$manifest_b64" \
    VERIFY_POLL_ATTEMPTS=3 VERIFY_POLL_DELAY_SECONDS=0 \
    bash "$verify" 2>&1
)" || status=$?
assert_eq "$status" "0" "healthy site passes"
assert_contains "$out" "Verified 6 files (gzip + identity)" "healthy summary"

# 2. Exact GitHub Pages bug: 0-byte gzip CSS fails fast after 2 polls even if identity works.
printf 'zero_byte_gzip_css\n' > "$mode_file"
status=0
out="$(
  PAGES_URL="$base_url" PAGES_MANIFEST_B64="$manifest_b64" \
    VERIFY_POLL_ATTEMPTS=6 VERIFY_POLL_DELAY_SECONDS=0 \
    bash "$verify" 2>&1
)" || status=$?
assert_eq "$status" "1" "0-byte gzip CSS fails"
assert_contains "$out" "empty 0-byte body" "0-byte error message"
assert_contains "$out" "Persistent 0-byte HTTP 200 responses" "0-byte early abort"

# 3. Corrupt/truncated gzip stream fails.
printf 'corrupt_gzip_js\n' > "$mode_file"
status=0
out="$(
  PAGES_URL="$base_url" PAGES_MANIFEST_B64="$manifest_b64" \
    VERIFY_POLL_ATTEMPTS=2 VERIFY_POLL_DELAY_SECONDS=0 \
    bash "$verify" 2>&1
)" || status=$?
assert_eq "$status" "1" "corrupt gzip fails"
assert_contains "$out" "invalid/truncated gzip payload" "corrupt gzip error message"

# 4. Stale content during CDN propagation succeeds once fresh content appears.
printf 'stale_then_fresh\n' > "$mode_file"
printf '0\n' > "$count_file"
status=0
out="$(
  PAGES_URL="$base_url" PAGES_MANIFEST_B64="$manifest_b64" \
    VERIFY_POLL_ATTEMPTS=4 VERIFY_POLL_DELAY_SECONDS=0 \
    bash "$verify" 2>&1
)" || status=$?
assert_eq "$status" "0" "stale deploy recovers during propagation polling"
assert_contains "$out" "content mismatch" "stale mismatch logged"
assert_contains "$out" "Verified 6 files (gzip + identity)" "recovered summary"

# 5. HTTP 503 fails loudly.
printf 'missing_terms\n' > "$mode_file"
status=0
out="$(
  PAGES_URL="$base_url" PAGES_MANIFEST_B64="$manifest_b64" \
    VERIFY_POLL_ATTEMPTS=2 VERIFY_POLL_DELAY_SECONDS=0 \
    bash "$verify" 2>&1
)" || status=$?
assert_eq "$status" "1" "HTTP 503 fails"
assert_contains "$out" "HTTP 503" "HTTP 503 error message"

if [[ "$failures" -ne 0 ]]; then
  echo "${failures} failure(s)" >&2
  exit 1
fi

echo "pages verification helper checks passed"
