#!/usr/bin/env bash
# The Mac tests, on the host: they reach a Mac over ssh with this user's keys,
# which no sandbox holds. So they run from the committed tree (`git archive
# HEAD`, nothing a sandbox wrote), its packages installed from bun.lock,
# frozen, with no install scripts, by a pinned bun.
#
#   test/mac.sh minime
set -euo pipefail
mac=${1:?usage: test/mac.sh <ssh host of a Mac>}
cd "$(dirname "$0")/.."
dir=${XDG_CACHE_HOME:-$HOME/.cache}/alchemy-host-mac-test
mkdir -p "$dir/src"
git archive HEAD | tar -x -C "$dir/src"
cd "$dir/src"
mise exec bun@1.4.4 -- bun install --frozen-lockfile --ignore-scripts >/dev/null
ALCHEMY_HOST_MAC=$mac mise exec bun@1.4.4 -- bunx --bun alchemy-test --sequential --timeout 180000 --retry 0 test/mac.test.ts
