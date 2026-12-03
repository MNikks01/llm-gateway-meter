#!/usr/bin/env bash
# Smoke test a deployed gateway: health, readiness, and (with the admin token) a tenant, a plain and a streamed
# completion, a retried tenant create refused as a duplicate, and the usage, budget and metrics they leave behind.
# Usage: scripts/smoke.sh <base-url> [admin-token] [model]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [admin-token] [model]}"
ADMIN="${2:-}"
MODEL="${3:-sarvam-m}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"

if [ -n "$ADMIN" ]; then
  NAME="smoke-$RANDOM$RANDOM"
  create() { curl -s -w '\n%{http_code}' -X POST "$BASE/admin/tenants" -H "authorization: Bearer $ADMIN" -H "content-type: application/json" -d "{\"name\":\"$NAME\",\"monthlyBudgetUsd\":5}"; }
  FIRST=$(create); SECOND=$(create)
  KEY=$(printf '%s' "$FIRST" | sed -n 's/.*"apiKey":"\([^"]*\)".*/\1/p')
  [ -n "$KEY" ] || fail "tenant create: $FIRST"
  [ "$(printf '%s' "$SECOND" | tail -1)" = 409 ] || fail "retried create made a second tenant"

  chat() { curl -s -X POST "$BASE/v1/chat/completions" -H "authorization: Bearer $KEY" -H "content-type: application/json" -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"smoke\"}]$1}"; }
  chat "" | grep -q '"choices"' || fail "completion"
  chat ',"stream":true' | grep -q 'data: \[DONE\]' || fail "streamed completion"
  [ "$(status "$BASE/v1/chat/completions" -X POST -H "authorization: Bearer nope" -H "content-type: application/json" -d '{}')" = 401 ] || fail "bad key accepted"

  curl -s "$BASE/v1/usage" -H "authorization: Bearer $KEY" | grep -q "\"requests\":2" || fail "usage not recorded"
  curl -s "$BASE/v1/budget" -H "authorization: Bearer $KEY" | grep -q '"monthlyBudgetUsd":5' || fail "budget"
  curl -s "$BASE/metrics" | grep -q "llm_tokens_total{tenant=\"$NAME\"" || fail "token metrics"
fi
echo "smoke ok: $BASE"
