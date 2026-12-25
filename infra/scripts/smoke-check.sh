#!/usr/bin/env bash
set -euo pipefail
# Read-only public smoke check for the running Nosvel deployment.
BASE="${BASE:-https://nosvel.example.com}"
LEGACY="${LEGACY:-https://legacy2.example.net}"
fail() { echo "FAIL: $*" >&2; exit 1; }

health="$(curl -fsS -m 10 "${BASE}/share/health")" || fail "health endpoint unreachable"
echo "$health" | grep -q '"ok":true' || fail "health not ok: $health"

for path in /share /share/login /share; do
  code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "${BASE}${path}")" || fail "GET ${path} failed"
  case "$code" in 2*|3*|4*) ;; *) fail "${path} returned HTTP $code" ;; esac
done

csp="$(curl -fsS -m 10 -D - -o /dev/null "${BASE}/share/login" | tr -d '\r' | grep -i '^content-security-policy:')" || fail "missing CSP"
echo "$csp" | grep -q "unsafe-inline" && fail "CSP still allows unsafe-inline"
echo "$csp" | grep -q "script-src 'self'" || fail "CSP script-src not self-only"

admin="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "${BASE}/share/admin")" || fail "admin route check failed"
[ "$admin" = "303" ] || echo "$admin" | grep -qE '^(200|302|303|401|403)$' || fail "admin returned HTTP $admin"

legacy_code="$(curl -sS -m 10 -o /dev/null -w '%{http_code} %{redirect_url}' "${LEGACY}/")" || true
if [ -n "$legacy_code" ]; then
  echo "legacy redirect: $legacy_code"
fi

echo "smoke check passed: $BASE"
