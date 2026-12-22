#!/usr/bin/env bash
# Reproduces the fixed phase 0B audio fixture (Windows x64, PowerShell System.Speech "Microsoft Zira Desktop", ffmpeg 9.0.1).
# Output: master48k.wav (committed fixture) and derived clips; all 16-bit PCM mono WAV + raw f32le for the benchmarks.
# NOTE: anoisesrc uses a random default seed, so regenerated white-noise samples are not bit-identical to the committed fixture.
# Use the committed fixture/master48k.wav for exact reproduction of the recorded measurements.
set -euo pipefail
OUT="${1:-.}"
mkdir -p "$OUT"
powershell -NoProfile -ExecutionPolicy Bypass -File "$(dirname "$0")/make-sample.ps1" -OutDir "$OUT"
cd "$OUT"
ffmpeg -hide_banner -loglevel error -y -i tts.wav -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=2" -f lavfi -i "anoisesrc=color=white:amplitude=0.08:sample_rate=48000:duration=1.24" -filter_complex "[0:a]aresample=48000,apad=whole_dur=10.24[s];[1:a]volume=0.3,adelay=5360|5360[t];[2:a]volume=0.6,adelay=7360|7360[n];[s][t][n]amix=inputs=3:duration=first:normalize=0,atrim=0:10.24,asetpts=N/SR/TB[out]" -map "[out]" -ac 1 -ar 48000 -c:a pcm_s16le master48k.wav
for spec in "speech:0:5.36" "tone:5.36:2.0" "noise:7.36:1.24" "silence:8.6:1.64"; do
  name=${spec%%:*}; rest=${spec#*:}; ss=${rest%%:*}; dur=${rest#*:}
  ffmpeg -hide_banner -loglevel error -y -ss "$ss" -t "$dur" -i master48k.wav -ac 1 -ar 48000 -c:a pcm_s16le "${name}48k.wav"
  ffmpeg -hide_banner -loglevel error -y -ss "$ss" -t "$dur" -i master48k.wav -ac 1 -ar 16000 -c:a pcm_s16le "${name}16k.wav"
done
ffmpeg -hide_banner -loglevel error -y -i master48k.wav -ac 1 -ar 16000 -c:a pcm_s16le master16k.wav
for f in master16k speech16k tone16k noise16k silence16k master48k speech48k tone48k noise48k silence48k; do
  ffmpeg -hide_banner -loglevel error -y -i "$f.wav" -f f32le -ac 1 "$f.f32"
done
sha256sum master48k.wav master16k.wav speech16k.wav
