#!/bin/sh
# starhive broker entry point shipped inside a release (oracle-plan §2.4).
#
# The release is self-contained: PATH prefers the portable runtime, then the
# pinned CLIs. State, logs and the managed tmux socket live under the release
# root; the user's system tmux server and shell profile are untouched.
set -eu
umask 077
RELEASE=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
DATA=$(CDPATH= cd -- "$RELEASE/../.." && pwd -P)
CONFIG="$DATA/config.json"
[ -f "$CONFIG" ] || { echo "missing $CONFIG" >&2; exit 2; }
PATH="$RELEASE/runtime/node:$RELEASE/runtime/claude:$RELEASE/runtime/codex/bin:$PATH"
export PATH
exec "$RELEASE/runtime/node/node" "$RELEASE/runtime/launcher/launcher.mjs" "$CONFIG"
