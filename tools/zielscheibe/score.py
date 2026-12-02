"""Scores one run of the Zielscheibe test window from its click log (and its AXPress events).

Usage: python3 score.py <log.jsonl> [first click index] [number of clicks]
Reports hits, the offset from each target's centre by size class, and the pace of the clicks.
"""
import json
import math
import statistics
import sys

path = sys.argv[1]
first = int(sys.argv[2]) if len(sys.argv) > 2 else 0
events = [json.loads(line) for line in open(path) if line.strip()]
start = events[0]
frames = {t["name"]: t["frame"] for t in start["targets"]}
# A press through the Accessibility API (AXPress) hits its target by construction and has no point
presses = [e for e in events if e["event"] == "press"]
if presses:
    pressed = {e["hit"] for e in presses}
    span = (presses[-1]["t"] - presses[0]["t"]) / 1000
    print(f"{len(presses)} presses (AXPress, no mouse event), {len(pressed)} of {len(frames)} targets, "
          f"first to last {span:.1f} s")
clicks = [e for e in events if e["event"] == "click"][first:]
if len(sys.argv) > 3:
    clicks = clicks[: int(sys.argv[3])]
if not clicks:
    sys.exit("no clicks in the log")

hits = [c for c in clicks if c.get("hit")]
distinct = {c["hit"] for c in hits}
missed_targets = sorted(set(frames) - distinct)
offsets = [math.hypot(c["dx"], c["dy"]) for c in clicks]
print(f"{len(clicks)} clicks, {len(hits)} hits, {len(distinct)} of {len(frames)} targets hit"
      + (f", not hit: {', '.join(missed_targets)}" if missed_targets else ""))
print(f"offset from the nearest centre: mean {statistics.mean(offsets):.2f} pt, max {max(offsets):.2f} pt")
by_size = {}
for c in clicks:
    by_size.setdefault(frames[c["nearest"]][2], []).append(c)
for size in sorted(by_size, reverse=True):
    row = by_size[size]
    shown = "  ".join(f"{c['nearest']}:{'hit' if c.get('hit') else 'MISS'}({c['dx']:+.1f},{c['dy']:+.1f})" for c in row)
    print(f"  {int(size):>2} pt  {sum(1 for c in row if c.get('hit'))}/{len(row)}  {shown}")
gaps = [(b["t"] - a["t"]) / 1000 for a, b in zip(clicks, clicks[1:])]
span = (clicks[-1]["t"] - clicks[0]["t"]) / 1000
print(f"first to last click {span:.1f} s" + (f", gaps median {statistics.median(gaps):.2f} s, max {max(gaps):.1f} s" if gaps else ""))
