#!/usr/bin/env bash
# Model-checks LockAbandon.tla with TLC for every *.cfg here.
# Needs Java 11+; downloads tla2tools.jar (TLA+ 1.8.0) into the cache once.
# The whole set takes a bit over an hour on 4 workers: C_ThreeRunsEnd and
# L_RetryLoopStuck are about 25 minutes each, K_Cap2Stuck and A_SlowAbandoner
# about 10. The rest finish in a few minutes together. Pass config names to
# run some of them: bash check.sh W_StuckCycles.cfg X_StuckNoGrace.cfg
# TLC_WORKERS sets the worker count (default: auto).
set -euo pipefail
cd "$(dirname "$0")"
JAR="${TLA2TOOLS_JAR:-${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools-1.8.0.jar}"
if [[ ! -f "$JAR" ]]; then
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
fi
status=0
for cfg in ${@:-*.cfg}; do
  name="${cfg%.cfg}"
  meta="${TMPDIR:-/tmp}/tlc-lock-abandon-$name"
  rm -rf "$meta"
  # Liveness is checked once, at the end: the periodic checks of the partial
  # graph are most of the time otherwise.
  out=$("${JAVA:-java}" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers "${TLC_WORKERS:-auto}" -deadlock \
    -lncheck final -metadir "$meta" -config "$cfg" LockAbandon.tla 2>&1 || true)
  rm -rf "$meta"
  # TLC 1.8 writes a trace specification beside the module on a violation.
  rm -f LockAbandon_TTrace_*.tla LockAbandon_TTrace_*.bin
  states=$(grep -oE '[0-9,]+ distinct states found' <<<"$out" | tail -1)
  if grep -q 'No error has been found' <<<"$out"; then result=holds
  elif grep -qE 'is violated|Temporal propert(ies were|y [A-Za-z]+ was) violated' <<<"$out"; then result=violated
  else result=error; echo "$out" >&2; fi
  # The witnesses and the counterfactuals are expected to be violated, each by
  # the property it is there for: a violation of another one says nothing
  # about the one meant. A counterfactual checks only WaiterServed: TLC 1.7
  # does not name a violated liveness property, TLC 1.8 does.
  case "$name" in
    W_HappyPath) violates='Invariant NoHappyPath is violated' ;;
    W_StuckCycles) violates='Invariant NeverCycles is violated' ;;
    X_*) violates='Temporal properties were violated|Temporal property WaiterServed was violated' ;;
    *) violates= ;;
  esac
  if [[ -n "$violates" ]]; then
    if [[ "$result" == violated ]] && grep -qE "$violates" <<<"$out"; then ok=expected
    else ok=UNEXPECTED; status=1; fi
  elif [[ "$result" == holds ]]; then ok=expected
  else ok=UNEXPECTED; status=1; fi
  printf '%-22s %-9s %-10s %s\n' "$name" "$result" "$ok" "${states:-}"
done
exit $status
