#!/usr/bin/env bash
# M0 E2 source probe (one-off): print the exact path:line evidence behind the
# "conversation.content factory is the embeddable stock entry" conclusion.
#
# Usage: bash docs/evidence/m0-exp-r1-layout/bin/e2-source-probes.sh > logs/e2-source-probes.txt
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
D="$ROOT/profiles/default/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai"

section() { printf '\n===== %s =====\n' "$1"; }
lines() { # file start end
  printf -- '--- %s:%s-%s ---\n' "${1#$ROOT/}" "$2" "$3"
  nl -ba "$1" | sed -n "${2},${3}p"
}
grepn() { # file pattern
  printf -- '--- grep %s ---\n' "${1#$ROOT/}"
  grep -n "$2" "$1" || true
}

section "E2-1 stock conversation client export surface (no React component exports)"
grepn "$D/dsh-client-ui-conversation/package.json" '"\./client"\|"\./src/\*"\|"default"'
grepn "$D/dsh-client-ui-conversation/lib/client.js" '^\s*exports\.'

section "E2-2 the public factory entry: conversation.content (scope session-maybe)"
lines "$D/dsh-client-ui-conversation/lib/client.js" 22732 22774
grepn "$D/dsh-client-ui-conversation/lib/types/client/contract/slots.d.ts" "variant: 'main' | 'embedded'"

section "E2-3 factory body renders data-conversation-content; embedded variant is a CSS/mode branch"
lines "$D/dsh-client-ui-conversation/lib/client.js" 20411 20425
lines "$D/dsh-client-ui-conversation/lib/client.js" 20544 20559

section "E2-4 stock precedent: ui-subagent embeds conversation.content with variant embedded"
lines "$D/dsh-client-ui-subagent/lib/client.js" 790 803
grepn "$D/dsh-client-ui-subagent/lib/client.js" 'sidebar.chat.conversation'

section "E2-5 every entry gets renderFactorySlot; no child-declaration ownership gate for factories"
lines "$D/dsh-client-ui-renderer/lib/client.js" 322 334
lines "$D/dsh-client-ui-renderer/lib/client.js" 736 761

section "E2-6 session scope comes from the ambient root ScopeProvider(session-maybe) / ui-session main binding"
lines "$D/dsh-client-ui-renderer/lib/client.js" 1267 1276
lines "$D/dsh-client-ui-session/lib/client.js" 800 806
lines "$D/dsh-client-ui-session/lib/client.js" 930 940

section "E2-7 why the whole stock panel is not the route: main=conversation is a keyed entry owning main.conversation"
lines "$D/dsh-client-ui-conversation/lib/client.js" 23035 23050
lines "$D/dsh-client-ui-layout/lib/client.js" 641 668
lines "$D/dsh-client-ui-layout/lib/client.js" 117 121
