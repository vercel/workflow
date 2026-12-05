#!/usr/bin/env bash
# Model-checks ConsumptionOrder.tla with TLC for every *.cfg here.
# Needs Java 11+; downloads tla2tools.jar (TLA+ 1.8.0) into the cache once.
# `Marks` takes about ten minutes and `Marks_Wide` considerably longer; pass config names
# to run some of them: ./check.sh NoMarks.cfg MarkAhead.cfg
# CI runs `Marks_Reduced` in their place (.github/workflows/tla-models.yml).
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
  module=ConsumptionOrder
  case "$name" in Snapshot_*) module=SnapshotBoundary ;; esac
  out=$(java -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers auto -deadlock \
    -metadir "${TMPDIR:-/tmp}/tlc-consumption-order-$name" -config "$cfg" "$module.tla" 2>&1 || true)
  states=$(grep -oE '[0-9,]+ distinct states found' <<<"$out" | tail -1)
  if grep -q 'No error has been found' <<<"$out"; then result=holds
  elif grep -q 'is violated' <<<"$out"; then result=violated
  else result=error; echo "$out" >&2; fi
  # The controls and the coverage probes are expected to be violated.
  case "$name:$result" in
    Snapshot_SlotCursor:violated|Snapshot_LaggingCursor:violated)
      if grep -q "Invariant Agrees is violated" <<<"$out"; then ok=expected
      else ok=UNEXPECTED; status=1; fi ;;
    Snapshot_SlotCursor:*|Snapshot_LaggingCursor:*) ok=UNEXPECTED; status=1 ;;
    NoMarks:violated|MarkAhead:violated|MixedMarks:violated|Cov_*:violated) ok=expected ;;
    NoMarks:*|MarkAhead:*|MixedMarks:*|Cov_*:*) ok=UNEXPECTED; status=1 ;;
    *:holds) ok=expected ;;
    *) ok=UNEXPECTED; status=1 ;;
  esac
  printf '%-32s %-9s %-10s %s\n' "$name" "$result" "$ok" "${states:-}"
done
exit $status
