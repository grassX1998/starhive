#!/bin/sh
# Reproduce the M5 full-chain acceptance (WP11b).
set -eu
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo /home/grasszhang/workspace/projects/starhive)"
# First run on a pristine target:
PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target local
# Repeat run when the previous deployment was intentionally kept (non-purge):
# PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target local --allow-existing
# glu is a real host: run only with the documented SSH authorization. Its
# deployment is kept between runs, so repeat runs use --allow-existing.
PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target glu
PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target glu --allow-existing
