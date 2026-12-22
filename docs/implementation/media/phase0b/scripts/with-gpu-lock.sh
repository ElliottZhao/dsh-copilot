#!/usr/bin/env bash
# Exclusive GPU admission for phase0b spikes. Treats locks older than 45 minutes as stale.
set -u
LOCK=/c/Users/ellio/.dsh/media-spike/gpu.lock
WAIT_START=$(date +%s)
while true; do
  if mkdir "$LOCK" 2>/dev/null; then break; fi
  if [ -d "$LOCK" ]; then
    NOW=$(date +%s); MT=$(stat -c %Y "$LOCK" 2>/dev/null || echo "$NOW"); AGE=$((NOW - MT));
    if [ "$AGE" -gt 2700 ]; then
      echo "stale GPU lock age=${AGE}s; reclaiming" >&2;
      rmdir "$LOCK" 2>/dev/null || rm -rf "$LOCK" 2>/dev/null; continue;
    fi
  fi
  sleep 3
done
echo "owner_pid=$$ cmd=$*" > "$LOCK/owner" 2>/dev/null || true
echo "gpu-lock-acquired wait_s=$(( $(date +%s) - WAIT_START ))" >&2
cleanup() { rc=$?; rm -rf "$LOCK" 2>/dev/null; echo "gpu-lock-released rc=$rc" >&2; return $rc; }
trap cleanup EXIT INT TERM
"$@"
RC=$?
exit $RC