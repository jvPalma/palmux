#!/usr/bin/env bash
# ── A Kitty image drawn by placeholder cells, as a program inside tmux sends one ──
# Prints a red block of 2×2 cells. Run it in a tmux pane shown by palmux:
#
#     tmux set -g allow-passthrough on     # tmux's default is off, and it then drops the image
#     ./scripts/fixtures/kitty-placeholder.sh
#
# Two halves that travel separately. The image goes through tmux untouched, in its passthrough
# sequence, and tmux never learns of it. The cells are ordinary text that tmux stores and redraws,
# so the image follows a scroll, a window switch or a re-attach. A square that does not come back
# after `tmux new-window` and `tmux last-window` is a placeholder the terminal did not draw.
set -euo pipefail

IMAGE_ID=31
# 20×40 pixels of solid red, PNG.
PNG=iVBORw0KGgoAAAANSUhEUgAAABQAAAAoCAIAAABxU02MAAAAI0lEQVRIx+3LMQEAAAQAMPTvTAdO27/s2KvDlWVZlmVZfp4HBOYBT8NAEdwAAAAASUVORK5CYII=

# tmux ends its passthrough at the first ESC \ that is not doubled, so every ESC inside is.
passthrough() { printf '%s' $'\ePtmux;'"${1//$'\e'/$'\e\e'}"$'\e\\'; }

# a=T,U=1  store the image and give it a virtual placement, 2 columns by 2 rows
# q=2      no reply: it would arrive as typed text in the shell that ran this
passthrough $'\e_G'"a=T,U=1,q=2,i=${IMAGE_ID},c=2,r=2,f=100;${PNG}"$'\e\\'

# Each cell is U+10EEEE carrying its row and its column as combining marks, and its foreground
# colour is the image id. Written as UTF-8 bytes, because bash prints \U as it stands in a C locale.
CELL=$'\xf4\x8e\xbb\xae'
MARKS=($'\xcc\x85' $'\xcc\x8d') # U+0305 is 1, U+030D is 2
for row in "${MARKS[@]}"; do
  printf '\e[38;5;%dm' "$IMAGE_ID"
  for col in "${MARKS[@]}"; do printf '%s' "$CELL$row$col"; done
  printf '\e[39m\n'
done
