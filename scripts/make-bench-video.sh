#!/bin/bash
# Локальные фикстуры для бенчмарка. В git не коммитятся.
set -euo pipefail
out="${1:-/tmp/nle-fixtures}"
mkdir -p "$out"

ffmpeg -y -hide_banner -loglevel error \
  -f lavfi -i testsrc=size=160x90:rate=30 \
  -f lavfi -i sine=frequency=880:sample_rate=48000 \
  -t 12 \
  -c:v libx264 -preset ultrafast -tune zerolatency -bf 0 -g 30 -keyint_min 30 -sc_threshold 0 \
  -pix_fmt yuv420p -c:a aac -b:a 96k \
  "$out/sample-12s.mp4"

ffmpeg -y -hide_banner -loglevel error \
  -f lavfi -i testsrc=size=64x36:rate=30 -t 16 \
  -c:v libx264 -preset ultrafast -tune zerolatency -bf 0 -g 30 -keyint_min 30 -sc_threshold 0 \
  -pix_fmt yuv420p -b:v 40M -minrate 40M -maxrate 40M -bufsize 40M \
  -x264-params nal-hrd=cbr:filler=1 -an \
  "$out/cbr-16s.mp4"

python3 - <<PY
from pathlib import Path
Path("$out/list.txt").write_text("".join("file $out/cbr-16s.mp4\\n" for _ in range(16)))
PY

ffmpeg -y -hide_banner -loglevel error -f concat -safe 0 -i "$out/list.txt" -c copy "$out/bench-1gb.mp4"
ffprobe -v error -show_entries format=duration,size -of default=nw=1 "$out/bench-1gb.mp4"
echo "готово: $out"
