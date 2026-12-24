# Spec Delta

## Purpose

Draws images inline in palmux terminals with the SIXEL, iTerm2 and Kitty protocols, including inside tmux, within bounded memory.

## ADDED Requirements

### Requirement: Kitty graphics draw in the terminal
With inline images on, the terminal SHALL accept Kitty graphics commands for direct transmission (`t=d`) in PNG and raw RGB/RGBA, placement, deletion and the `a=q` query, and SHALL answer the query. File transmission (`t=f`, `t=t`, `t=s`) SHALL be refused with an error reply.

#### Scenario: chafa draws with Kitty
- **WHEN** `chafa -f kitty image.png` runs in a bare palmux shell
- **THEN** the image is drawn at the cursor

#### Scenario: File transmission refused
- **WHEN** a program sends a Kitty command with `t=f`
- **THEN** the terminal replies `ENOTSUP` and draws nothing

### Requirement: Kitty Unicode placeholders work inside tmux
The terminal SHALL draw Kitty virtual placements (`U=1`) at the cells that hold the U+10EEEE placeholder character, sized by its row and column diacritics, so an image sent through tmux passthrough follows tmux's redraws, scrolling and window switches.

#### Scenario: Image survives a tmux window switch
- **WHEN** `chafa -f kitty --passthrough tmux image.png` runs in a tmux pane (it prints U+10EEEE placeholders), and the owner switches tmux windows and back
- **THEN** the image is drawn again at the same cells

### Requirement: Every device-attributes query gets exactly one reply
A primary device-attributes query (`CSI c` or `CSI 0 c`) printed by a terminal's program SHALL get exactly one reply, `CSI ? 62 ; 4 ; 9 ; 22 c`, written by the server to that terminal's PTY whether or not a window is attached. A window SHALL never answer it. The reply SHALL be the same with inline images off; the images are then not drawn. A query printed while the palmux server process is not running is not answered.

#### Scenario: New terminal running tmux
- **WHEN** the owner creates a terminal tab and runs `tmux attach -t x`
- **THEN** `tmux display -p '#{client_termfeatures}'` for that client includes `sixel`

#### Scenario: Restored tmux client with no window
- **WHEN** palmux restores a terminal whose command is `tmux attach -t x` and no window is attached
- **THEN** that client's features include `sixel`

#### Scenario: A window is attached
- **WHEN** a window is attached to the terminal and a program queries DA1
- **THEN** the program receives exactly one reply

#### Scenario: Query during a tab switch
- **WHEN** tmux queries DA1 while the pane is switching to another session
- **THEN** the reply is sent once, to the terminal that asked

### Requirement: SIXEL draws inside tmux
Inside tmux 3.4 or later, a SIXEL image printed in a pane whose client has the `sixel` feature SHALL be drawn by palmux.

#### Scenario: timg in tmux
- **WHEN** `timg -ps image.png` runs in a tmux pane shown by palmux
- **THEN** the image is drawn, not tmux's "SIXEL IMAGE" placeholder box

### Requirement: Image memory stays bounded
Image storage SHALL keep its per-device limits for every protocol: on a phone at most 32 MB for pending, encoded and decoded image data together, and 2.4 megapixels per image; on a desktop the defaults of the pinned addon. An image over the limit SHALL be dropped without affecting the text.

#### Scenario: Oversized image on a phone
- **WHEN** a 4000×4000 image arrives on a phone
- **THEN** it is not drawn and the terminal keeps working
