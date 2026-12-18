#!/usr/bin/env bash
# Runs the reachability probe and the longer-bounds check against
# workflow-server's own specs/LockShards.tla, which is not copied here.
#   bash reproduce.sh <path to a workflow-server checkout at 90337d1> [config ...]
# It copies specs/LockShards.tla to a temporary directory, appends the probe
# (ChainOfThree.tla.txt) before the module's closing line, and model-checks
# the configurations here against the copy. The checkout is only read.
# Default: ProbeShippedAny and ExtSeq7Time0 (about 3 minutes); name
# ProbeShipped.cfg too for the full shipped-bounds probe (about 8 minutes).
# Needs Java 11+; TLA2TOOLS_JAR, JAVA and TLC_WORKERS as for ../check.sh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
server="${1:?usage: reproduce.sh <workflow-server checkout> [config ...]}"
shift
spec="$server/specs/LockShards.tla"
[[ -f "$spec" ]] || { echo "no $spec" >&2; exit 2; }
JAR="${TLA2TOOLS_JAR:-${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools-1.8.0.jar}"
if [[ ! -f "$JAR" ]]; then
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# Everything up to the closing line of =, the probe, the closing line.
last="$(grep -n '^=\{4,\}' "$spec" | tail -1 | cut -d: -f1)"
[[ -n "$last" ]] || { echo "no closing line in $spec" >&2; exit 2; }
{ head -n "$((last - 1))" "$spec"; cat "$here/ChainOfThree.tla.txt"; sed -n "${last}p" "$spec"; } > "$work/LockShards.tla"
status=0
cd "$work"
for cfg in ${@:-ProbeShippedAny.cfg ExtSeq7Time0.cfg}; do
  name="${cfg%.cfg}"
  cp "$here/$name.cfg" .
  out=$("${JAVA:-java}" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers "${TLC_WORKERS:-auto}" \
    -metadir "$work/meta-$name" -config "$name.cfg" LockShards.tla 2>&1 || true)
  rm -rf "$work/meta-$name"
  states=$(grep -oE '[0-9,]+ distinct states found' <<<"$out" | tail -1)
  if grep -q 'No error has been found' <<<"$out"; then result=holds
  elif grep -q 'is violated' <<<"$out"; then result=violated
  else result=error; echo "$out" >&2; fi
  case "$name" in
    ProbeShippedAny) violates='Invariant NoChainOfThree is violated' ;;
    *) violates= ;;
  esac
  if [[ -n "$violates" ]]; then
    if [[ "$result" == violated ]] && grep -q "$violates" <<<"$out"; then ok=expected
    else ok=UNEXPECTED; status=1; fi
  elif [[ "$result" == holds ]]; then ok=expected
  else ok=UNEXPECTED; status=1; fi
  printf '%-18s %-9s %-10s %s\n' "$name" "$result" "$ok" "${states:-}"
done
exit $status
