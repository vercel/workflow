#!/usr/bin/env bash
# Model-checks LockDisposable.tla with TLC for every *.cfg here (not the ones
# in server/, which has its own script).
# Needs Java 11+; downloads tla2tools.jar (TLA+ 1.8.0) into the cache once.
#
#   bash check.sh                  every configuration: about 35 minutes on 6
#                                  workers; Safe_Conc1, Safe_Conc2, Safe_Waitlist,
#                                  Live_Conc1 and Live_Conc2 are most of it
#   bash check.sh --fast           every configuration but the SLOW ones below:
#                                  every control, every probe, the unreduced
#                                  safety configurations and the small liveness
#                                  ones; about five minutes with
#                                  CHECK_JOBS=6 TLC_WORKERS=1
#   bash check.sh A.cfg B.cfg      some of them
#
# TLC_WORKERS sets the workers of one TLC (default: auto). CHECK_JOBS runs that
# many configurations at once (default: 1), e.g.
#   CHECK_JOBS=3 TLC_WORKERS=2 bash check.sh --fast
set -uo pipefail
cd "$(dirname "$0")"
JAR="${TLA2TOOLS_JAR:-${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools-1.8.0.jar}"
SLOW='Safe_Conc1 Safe_Conc2 Safe_Waitlist Live_Conc1 Live_Conc2 Live_Mixed Live_UnboundedGrace_Claim Safe_Bounds_Conc2'

# What a configuration is expected to do: empty for "holds", else the line TLC
# must print. The controls and the coverage probes are expected to be
# violated, each by the property it is there for: a violation of another one
# says nothing about the one meant. A liveness control checks only its own
# property; TLC 1.7 does not name a violated liveness property and 1.8 does,
# so both wordings are accepted.
expected() {
  local T='Temporal properties were violated|Temporal property .* was violated'
  case "$1" in
    NoAbandonBranch) echo 'Invariant AbandonedNeverLeased is violated' ;;
    NoAbandonBranch_LockLost) echo 'Invariant AbandonedNeverLost is violated' ;;
    DecideAtClaim) echo 'Invariant ReplayDeterminism is violated' ;;
    SuspendBeforeSettle|NoBackstop_LostWake|NoBackstop_ExpiredLease) echo "$T" ;;
    # Any number of lapsed grants: weak fairness is not enough (the slot goes
    # round the waiters, each grant outliving its grace).
    Live_UnboundedGrace_WF) echo "$T" ;;
    # A run that never comes: the others are served only by a grace that
    # keeps running out.
    Live_Never_BoundedGrace|Live_Never_NoGraceClock) echo "$T" ;;
    # What is not promised: the abandoned call of a dead run never leaves.
    Live_Never_DeadAbandoned|Live_Hang_DeadAbandoned) echo "$T" ;;
    # Fairness weakened one action at a time. These hold without it:
    Weak_NoDeliver_WaiterServed|Weak_NoDeliver_NoIdleGrant) ;;
    Weak_NoAsk_AbandonedAcquiredThenReleased) ;;
    Weak_NoRel_WaiterServed|Weak_NoRel_LiveWaiterHolds|Weak_NoRel_NoIdleGrant) ;;
    Weak_NoLease_AbandonedAcquiredThenReleased|Weak_NoLease_NoIdleGrant) ;;
    # ... and every other one stalls.
    Weak_*) echo "$T" ;;
    Cov_NeverAbandonedAfterClaim|Cov_NeverAbandRequeued|Cov_NeverAbandReclaimedGranted|Cov_NeverOwnHandoffToAband)
      echo "Action property $1 is violated" ;;
    Cov_*) echo "Invariant $1 is violated" ;;
  esac
}

# Checks one configuration and prints its line. Exit 1 when unexpected.
one() {
  local name="${1%.cfg}" meta out states result violates ok start
  meta="${TMPDIR:-/tmp}/tlc-lock-disposable-$name"
  rm -rf "$meta" "$meta.tmp"
  mkdir -p "$meta.tmp"
  start=$SECONDS
  # A temporary directory of its own: TLC unpacks the standard modules there,
  # and two TLCs at once (CHECK_JOBS) would otherwise read each other's.
  out=$("${JAVA:-java}" -XX:+UseParallelGC "-Djava.io.tmpdir=$meta.tmp" -cp "$JAR" tlc2.TLC -workers "${TLC_WORKERS:-auto}" -deadlock \
    -metadir "$meta" -config "$name.cfg" LockDisposable.tla 2>&1 || true)
  # A large configuration leaves gigabytes of states on disk, and newer TLC
  # releases write a trace spec beside the module on a violation.
  rm -rf "$meta" "$meta.tmp"
  rm -f LockDisposable_TTrace_*.tla LockDisposable_TTrace_*.bin
  states=$(grep -oE '[0-9,]+ distinct states found' <<<"$out" | tail -1)
  if grep -q 'No error has been found' <<<"$out"; then result=holds
  elif grep -qE 'is violated|Temporal properties were violated|Temporal property .* was violated' <<<"$out"; then result=violated
  else result=error; echo "$out" >&2; fi
  violates=$(expected "$name")
  ok=UNEXPECTED
  if [[ -n "$violates" ]]; then
    if [[ "$result" == violated ]] && grep -qE "$violates" <<<"$out"; then ok=expected; fi
  elif [[ "$result" == holds ]]; then ok=expected; fi
  printf '%-48s %-9s %-10s %5ss  %s\n' "$name" "$result" "$ok" "$((SECONDS - start))" "${states:-}"
  [[ "$ok" == expected ]]
}

if [[ "${1:-}" == --one ]]; then one "$2"; exit $?; fi

if [[ ! -f "$JAR" ]]; then
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar || exit 1
fi
if [[ "${1:-}" == --fast ]]; then
  cfgs=()
  for cfg in *.cfg; do
    [[ " $SLOW " == *" ${cfg%.cfg} "* ]] || cfgs+=("$cfg")
  done
elif [[ $# -gt 0 ]]; then cfgs=("$@")
else cfgs=(*.cfg); fi

status=0
printf '%s\n' "${cfgs[@]}" | xargs -P "${CHECK_JOBS:-1}" -n 1 bash "$0" --one || status=1
# The trace specs of configurations that were still running in parallel.
rm -f LockDisposable_TTrace_*.tla LockDisposable_TTrace_*.bin
exit $status
