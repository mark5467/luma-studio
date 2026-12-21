#!/bin/bash
# Overnight lights stress run. usage: ./overnight.sh 2026-12-21T12:20:00Z [parallel]
set -u
cd "$(dirname "$0")"
UNTIL=${1:?until time (UTC ISO)}; PAR=${2:-12}
MIN=$(( ( $(date -d "$UNTIL" +%s) - $(date +%s) ) / 60 ))
mkdir -p results
N="node --experimental-sqlite --no-warnings"
$N calendar.mjs > results/calendar.jsonl 2> results/calendar.err &
$N calendar.mjs 0.1 > results/calendar-outage.jsonl 2>> results/calendar.err &
python3 bridge_stress.py --minutes "$MIN" --out results/bridge.jsonl > results/bridge.log 2>&1 &
( while sleep 900; do node report.mjs results > /dev/null 2>&1; done ) & REP=$!
node run.mjs --until "$UNTIL" --par "$PAR" > results/run.log 2>&1
wait %1 %2 %3 2>/dev/null
kill $REP 2>/dev/null
node report.mjs results > /dev/null
echo "FINISHED $(date -u +%FT%TZ)" >> results/progress.log
