#!/bin/sh
# Merge a narration track into the walkthrough video.
#   sh video/merge.sh path/to/voice.m4a     -> video/skillpass-walkthrough-final.mp4
# If the voice is longer than the video, the last frame is held so nothing is cut off.
# Refuses to produce anything longer than the brief's 2-minute limit.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
VIDEO="$HERE/skillpass-walkthrough.mp4"
AUDIO="$1"
OUT="$HERE/skillpass-walkthrough-final.mp4"
v=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$VIDEO")
a=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$AUDIO")
total=$(python3 -c "print(max($v, $a))")
pad=$(python3 -c "print(max(0.0, $a - $v))")
if python3 -c "import sys; sys.exit(0 if $total <= 120 else 1)"; then :; else
  echo "Result would be ${total}s, over the 2-minute limit. Trim the narration and try again." >&2; exit 1
fi
ffmpeg -v error -y -i "$VIDEO" -i "$AUDIO" \
  -filter_complex "[0:v]tpad=stop_mode=clone:stop_duration=${pad}[v];[1:a]loudnorm=I=-16:TP=-1.5:LRA=11,apad[a]" \
  -map "[v]" -map "[a]" -t "$total" -c:v libx264 -preset medium -crf 20 -pix_fmt yuv420p \
  -c:a aac -b:a 160k -movflags +faststart "$OUT"
echo "video ${v}s, voice ${a}s -> $OUT (${total}s)"
