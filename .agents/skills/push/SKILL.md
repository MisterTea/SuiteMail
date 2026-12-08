---
name: push
description: >-
  Commit any uncommitted changes with a detailed message, pull with rebase from
  origin/main, run GitHub Actions CI locally using nektos/act (iterating until
  all jobs pass), and push directly to origin/main. Use when the user invokes
  /push or asks to commit, rebase, verify CI locally with nektos/act, and push
  to origin/main.
---

# Commit, Rebase, Local CI & Push (`/push`)

Commit pending changes with a detailed commit message, pull with rebase from `origin/main`, run the repository's GitHub Actions CI workflow (`.github/workflows/ci.yml`) locally using `nektos/act`, iterate on any failures until everything passes, and push directly to `origin/main`.

## Prerequisites

Verify `act` (`nektos/act`) and Docker are available and running:
```bash
which act && docker info >/dev/null
```
If Docker is not running or `act` is missing, stop and inform the user before proceeding.

## Step 1: Commit Changes with a Detailed Message

1. Review `git status -s` and `git diff` (and `git diff --cached`). Do not stage untracked scratch directories or secrets (e.g., `credentials.json`, `suitemail-release.jks`, `.env`).
2. If there are uncommitted changes, stage the intended files and create a commit with a **detailed message**:
   - **Subject line**: Conventional Commit format (`type(scope): description`), imperative mood, under 72 characters.
   - **Body**: Blank line followed by a clear, detailed explanation of *what* changed, *why* it changed, and any notable implementation details or test coverage.

## Step 2: Pull with Rebase

Sync with `origin/main` by pulling with rebase so CI validates the exact rebased tree that will be pushed:

```bash
git pull --rebase origin main
```

If rebase conflicts occur, resolve them carefully, `git rebase --continue`, and verify the rebased diff before proceeding.

## Step 3: Run Linux CI Jobs with `nektos/act`

Prepare a clean artifact directory so `linux-desktop` can share its `.deb` artifact with `linux-wayland`:

```bash
rm -rf /tmp/suitemail-act-artifacts && mkdir -p /tmp/suitemail-act-artifacts
```

1. **Run `test` first (fast feedback)** — executes `retry.test.sh`, `cargo test`, `npx tsc --noEmit`, `npm test`, `npm run test:electron`, and `npm run build`:
   ```bash
   act push -W .github/workflows/ci.yml -j test \
     --container-architecture linux/amd64 \
     -P ubuntu-latest=catthehacker/ubuntu:act-latest \
     --artifact-server-path /tmp/suitemail-act-artifacts
   ```

2. **Run `linux-desktop` and `linux-wayland`** — because `linux-wayland` has `needs: linux-desktop`, targeting `-j linux-wayland` runs `linux-desktop` first, uploads `linux-desktop-package`, and then runs the Wayland matrix (GNOME 46, GNOME 50, KDE Plasma 5.27):
   ```bash
   act push -W .github/workflows/ci.yml -j linux-wayland \
     --container-architecture linux/amd64 \
     -P ubuntu-22.04=catthehacker/ubuntu:act-22.04 \
     -P ubuntu-24.04=catthehacker/ubuntu:act-latest \
     --artifact-server-path /tmp/suitemail-act-artifacts
   ```

> **Note:** On Apple Silicon (`arm64`), `--container-architecture linux/amd64` is required to match GitHub's x86_64 runners and the `electron-builder --linux --x64` step.

## Step 4: Run the `ios` Job Natively on macOS

`act` cannot containerize `macos-15-intel` / Xcode jobs. When running on macOS (`uname -s` is `Darwin`), run the exact steps from the `ios` job in `.github/workflows/ci.yml`:

```bash
node --input-type=module -e 'import { buildMacAppleModel } from "./scripts/build-macos-apple-model.mjs"; await buildMacAppleModel(process.argv[1])' "${TMPDIR:-/tmp}/suitemail-apple-model"
npm run build:ios
npm run test:ios-rules
xcodebuild \
  -project ios/App/App.xcodeproj \
  -scheme App \
  -destination 'generic/platform=iOS Simulator' \
  -configuration Debug \
  -derivedDataPath ios/DerivedData \
  CODE_SIGNING_ALLOWED=NO \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=NO \
  EXCLUDED_ARCHS=x86_64 \
  build
```

If running on a non-macOS host, note clearly in the final summary that the `ios` job was skipped because Xcode is unavailable.

## Step 5: Iterate Until All CI Jobs Pass

- If any job fails:
  1. Read the failure output carefully and diagnose the root cause.
  2. Fix the code, tests, or workflow as needed (never skip or weaken tests just to get a green build).
  3. Commit the fix (or amend the unpushed commit with an updated detailed message).
  4. Re-run the failing job, and once it passes, re-run any other jobs that could be affected by your fix.
- Repeat until every job passes cleanly on the exact committed tree you intend to push.

## Step 6: Push Directly to `origin/main`

1. Verify the working tree is clean (`git status -s`) and check whether `origin/main` moved while CI ran:
   ```bash
   git fetch origin
   ```
   If `origin/main` has new commits, run `git pull --rebase origin main` and re-run CI before pushing.
2. Push directly to `origin/main`:
   ```bash
   git push origin HEAD:main
   ```
3. Report the pushed commit SHA(s) and a brief summary of all CI jobs that passed.
