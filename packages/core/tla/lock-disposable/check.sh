#!/usr/bin/env bash
# Model-checks LockDisposable.tla with TLC for every *.cfg here.
# Needs Java 11+; downloads tla2tools.jar (TLA+ 1.8.0) into the cache once.
# The whole set takes about half an hour on 8 workers; `Safe_Conc1`,
# `Safe_Conc2`, `Live_Conc1` and `Live_Conc2` are most of it. Pass config
# names to run some of them: bash check.sh NoAbandonBranch.cfg Cov_NeverLockLost.cfg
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
  meta="${TMPDIR:-/tmp}/tlc-lock-disposable-$name"
  rm -rf "$meta"
  out=$("${JAVA:-java}" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers "${TLC_WORKERS:-auto}" -deadlock \
    -metadir "$meta" -config "$cfg" LockDisposable.tla 2>&1 || true)
  # A large configuration leaves gigabytes of states on disk, and newer TLC
  # releases write a trace spec beside the module on a violation.
  rm -rf "$meta"
  rm -f LockDisposable_TTrace_*.tla LockDisposable_TTrace_*.bin
  states=$(grep -oE '[0-9,]+ distinct states found' <<<"$out" | tail -1)
  if grep -q 'No error has been found' <<<"$out"; then result=holds
  elif grep -qE 'is violated|Temporal properties were violated|Temporal property .* was violated' <<<"$out"; then result=violated
  else result=error; echo "$out" >&2; fi
  # The controls and the coverage probes are expected to be violated, each by
  # the property it is a control for: a violation of another one says nothing
  # about the one meant. A liveness control checks only its own property; TLC
  # 1.7 does not name a violated liveness property and 1.8 does, so both
  # wordings are accepted.
  case "$name" in
    NoAbandonBranch) violates='Invariant AbandonedNeverLeased is violated' ;;
    NoAbandonBranch_LockLost) violates='Invariant AbandonedNeverLost is violated' ;;
    DecideAtClaim) violates='Invariant ReplayDeterminism is violated' ;;
    SuspendBeforeSettle|NoBackstop_LostWake|NoBackstop_ExpiredLease) violates='Temporal properties were violated|Temporal property .* was violated' ;;
    Cov_NeverAbandonedAfterClaim) violates="Action property $name is violated" ;;
    Cov_*) violates="Invariant $name is violated" ;;
    *) violates= ;;
  esac
  if [[ -n "$violates" ]]; then
    if [[ "$result" == violated ]] && grep -qE "$violates" <<<"$out"; then ok=expected
    else ok=UNEXPECTED; status=1; fi
  elif [[ "$result" == holds ]]; then ok=expected
  else ok=UNEXPECTED; status=1; fi
  printf '%-32s %-9s %-10s %s\n' "$name" "$result" "$ok" "${states:-}"
done
exit $status
