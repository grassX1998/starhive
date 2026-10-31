#!/bin/sh
# Reproduce the M5 password-enrollment acceptance (WP-P3).
set -eu
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo $HOME/workspace/projects/starhive)"
# Creates a temporary user + independent sshd on ivo-wsl and removes both.
PUBLISH_EVIDENCE=1 node scripts/m5-password-acceptance.mjs
