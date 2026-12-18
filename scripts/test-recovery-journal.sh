#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
KOTLINC="${KOTLINC:-kotlinc}"
JAVA="${JAVA:-java}"
TMP="$(mktemp -d)"
PID=""
cleanup() {
  if [[ -n "$PID" ]]; then kill -9 "$PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

"$KOTLINC" \
  "$ROOT/plugins/call-tools/src/main/kotlin/dev/valenced/calltools/TimelineMath.kt" \
  "$ROOT/plugins/call-tools/src/main/kotlin/dev/valenced/calltools/AudioRecoveryJournal.kt" \
  "$ROOT/plugins/call-tools/src/main/kotlin/dev/valenced/calltools/FilePathGuard.kt" \
  "$ROOT/plugins/call-tools/src/main/kotlin/dev/valenced/calltools/BoundedOutputStream.kt" \
  "$ROOT/tests/kotlin/AudioSpecStub.kt" \
  "$ROOT/tests/kotlin/AudioRecoveryJournalSmoke.kt" \
  -include-runtime -d "$TMP/recovery-smoke.jar"

"$JAVA" -jar "$TMP/recovery-smoke.jar" normal "$TMP/normal"
"$JAVA" -jar "$TMP/recovery-smoke.jar" corrupt "$TMP/corrupt"
"$JAVA" -jar "$TMP/recovery-smoke.jar" header-repair "$TMP/header-repair"
mkdir -p "$TMP/crash"
"$JAVA" -jar "$TMP/recovery-smoke.jar" crash-write "$TMP/crash" >"$TMP/writer.log" 2>&1 &
PID=$!
READY=0
for _ in $(seq 1 200); do
  if find "$TMP/crash" -name '*.meta' -type f -size +0c | grep -q .; then READY=1; break; fi
  if ! kill -0 "$PID" 2>/dev/null; then break; fi
  sleep 0.05
done
if [[ "$READY" -ne 1 ]]; then
  cat "$TMP/writer.log"
  echo "FAIL crash writer did not commit a checkpoint" >&2
  exit 1
fi
kill -9 "$PID" 2>/dev/null || true
wait "$PID" 2>/dev/null || true
PID=""
"$JAVA" -jar "$TMP/recovery-smoke.jar" recover-crash "$TMP/crash"
echo "PASS recovery journal JVM smoke suite"
