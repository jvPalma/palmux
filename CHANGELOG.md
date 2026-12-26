# Changelog

All notable changes to palmux are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [2.0.0] — 2026-12-24

Shells that outlive the server, agents you can follow from any device, a chat view of a Claude Code
session, a desktop sidebar, Kitty images, and a markdown editor you type into as you read.

### Highlights

- **A restart no longer ends your shells.** They now belong to the PTY host, a small Rust program of its
  own. Restarting or updating the server leaves them running, and every window reconnects to them.
  **The first start of 2.0.0 is still a cold one**: see Upgrade notes.
- **See which agent needs you.** A terminal tab carries a mark when its agent waits for an answer or has
  finished. Run `palmux hooks install` once for Claude Code to report by itself, and set `notify` to get
  a push on your phone when nobody is looking.
- **A terminal as a chat.** Ctrl+Alt+A shows a Claude Code session as a conversation you can answer, on
  the desktop and on a phone. It is the same session, and palmux calls no model API.
- **A sidebar with every tab.** The desktop lists all tabs and groups down the left edge, whatever pane
  they are in, and counts the terminals that wait or have finished.
- **Type in the formatted markdown.** Read on a `.md` file is an editor, and the parts you do not touch
  keep their exact source.

### Added

- **PTY host.** `yarn build:native` builds it (Rust, Linux x86-64). Without it palmux runs the shells in
  the server, as before. `scripts/stop.sh --all` ends the host and its shells; plain `stop.sh` leaves them
  running for the next start.
- **Marks on terminal tabs**, on the strip, in the sidebar and in the phone's drawer: waiting, done and
  bell. They come from Claude Code's hooks, `palmux notify <working|waiting|done|none>`, a bell, and the
  OSC 9 and OSC 777 notifications. Looking at the terminal clears its mark. Inside tmux the mark follows
  the pane to whichever tab shows it.
- **Push notifications through ntfy.** Set `notify.ntfy` (`url`, `topic`, and a token in
  `~/.config/palmux/env`). With `publicUrl` set, a tap opens the terminal.
- **Chat view**, also as Show as chat in the tab menu, with a message field, Stop, and buttons to answer
  a permission request. A Claude Code session started without the hooks can be read but not written to.
- **Workspace sidebar.** Ctrl+Alt+B or the button at the top of the rail shows and hides it. Rows drag to
  reorder and to join or leave a group.
- **Kitty graphics**: `chafa -f kitty`, and inside tmux `chafa -f kitty --passthrough tmux` with
  `set -g allow-passthrough on`.
- **Mermaid diagrams** in markdown, in the theme's colours.
- **HTML files have a Read view.** It runs the page's own scripts and styles and loads nothing from the
  network.
- **Ctrl+Alt+P goes to a file** of the active Source Control project by name.
- **Phone width for a web tab.** A button in its header shows the page 390px wide.
- **Ghostty themes.** Settings → Theme → Import takes a Ghostty theme's URL, or the whole file pasted.
- **`palmux skill` and `palmux mcp`** let an agent use palmux: `claude mcp add palmux -- palmux mcp`. The
  same text is at `/palmux-skill-and-mcp.txt`, with no login and nothing about the machine.
- **`palmux` works from a bundle.** `bin/palmux open <file>` runs the command and `bin/palmux` the server.
  In a checkout `yarn build:cli` makes the command start faster.
- **`PALMUX_TAB_ID` and `PALMUX_TAB_GEN`** in every shell name the terminal it runs in.

### Changed

- **The desktop is denser.** Buttons, fields, tabs and menu items are 24px high (28px before). A phone
  keeps 36px.
- **A markdown file that formatted editing would change opens in Edit** and says so: front matter (or
  a rule on the first line with another one below), some HTML, link definitions, boxes in a
  numbered list, table text past the last column, mixed line endings, or a very large file.
- **A shell that cannot start says why.** The pane shows the error and keeps the tab and what it was
  running, so Reconnect can try again.
- **A phone holds less for terminal images**: 2.4 megapixels an image and at most 30 MB a terminal.
- **The server answers a program's question about the terminal (DA1) itself**, so tmux learns that images
  work even with no window open.

### Fixed

- **A reconnect no longer lands in another terminal.** When a terminal has closed and a new one took its
  number, the pane says "This tab is another terminal now." and offers to open it.
- **Two windows that create a terminal at the same moment** each get one of their own, and a connection lost
  in that moment never makes a second one.
- **Closing a tab closes the terminal you were asked about**, never a new one that took its number. While
  the connection is down nothing closes, and a message says so.
- **A window still on 1.4** only reconnects to a running terminal that no window shows, and it cannot close a
  terminal. Reload it.
- **What you type while a shell starts** reaches it, up to 64 KB, after the command palmux restores there.
- **What you paste, upload or dictate goes only to the terminal you started it in**, also when the browser asks
  first, and so does a key held on the extra-keys bar. Otherwise nothing is typed, and a message gives an uploaded
  file's path.
- **Ctrl+Shift+V and Ctrl+Shift+C work on a hardware keyboard connected to a phone**, and so does Ctrl+V with
  "Ctrl+V pastes" on.
- **A recording started in the Dictation view goes on when you open another view.** It shows the same message with
  Stop as any other recording, and the phone's drawer no longer closes when the words arrive.
- **A terminal's answers to a program** no longer land in another terminal after a tab switch, or in a new shell after
  a reconnect.
- **A tmux session you chose for a new terminal** is still opened after a restart that came before the shell.
- **A window of its own that was away for a while** takes back only the tabs it had, and no longer another tab that got
  one of their numbers.
- **A late key from a window that just lost a terminal** no longer reaches it.
- **The microphone goes off** when the browser allows it and then cannot record.
- **A tab switch no longer shows an image of the terminal you left.**
- **A slow reconnect keeps the last screen** until the new one is there.
- **An interrupted update no longer leaves palmux without a bundle.** The previous one goes back on the
  next start or the next check.

### Removed

- **The hand-over of shells on `SIGUSR1`.** The PTY host replaces it. The signal
  is logged and ignored now.

### Upgrade notes

- **Build the client before you restart the server** (`yarn build`). The 1.4 client cannot open a terminal on
  a 2.0 server that has just started: each one says "Session ended." and a reload does not help until the new
  client is built. A service that runs from a checkout starts the new server after a crash too, so do not leave
  the checkout updated and the client old.
- **The first restart into 2.0.0 is a cold start.** A 1.4 server owns its shells, so they end with it.
  Terminals come back in their folder with their command typed again. `tmux` sessions reattach; a shell
  that was not in `tmux` loses what it was running, so choose the moment. Later restarts keep the shells.
- **Build the PTY host before that restart**: install `rustup`, run `rustup target add
  x86_64-unknown-linux-musl`, then `yarn build:native`. Without it every restart stays a cold one.
- **Your config directory loses its group and other write access** when the PTY host is started: the host
  refuses a directory that others may write to.
- **Run `palmux hooks install` once per machine** for Claude Code to report and to answer from the chat
  view. A Claude Code session that was already open may need a new start to pick the hooks up.
- **Reload each window** after the restart (Settings → Reload app).
- **Kitty graphics in tmux** need `set -g allow-passthrough on` in `~/.tmux.conf`, and
  `--passthrough tmux` on the `chafa` command.
- **To go back to 1.4**, run `scripts/stop.sh --all` first. 1.4 does not know the PTY host, and its
  shells would run on unseen.

## [1.4.0] — 2026-12-11

Two new shortcuts, a chosen tab that takes the keyboard at once, app shortcuts inside a proxied web
page, a tmux picker that tells a failure from an empty server, PDF, audio and video viewers, a
clickable path above every file, open files that follow the disk, a calmer markdown viewer, and a much
lighter app load.

### Highlights

- **Open files follow the disk.** When an agent or a shell changes a file you have open, its tab shows
  the new text within about two seconds, with the cursor where it was. Unsaved edits are never
  replaced, and a save no longer overwrites a file that changed under it: the header offers Reload or
  Overwrite.
- **PDF, audio and video viewers.** A PDF draws page by page and fetches only the bytes a page needs;
  audio and video play and seek. A file palmux cannot show says why and offers a Download.
- **A clickable path above every file.** Each crumb opens a menu of its folder, so you can walk the
  tree and open a sibling without the Explorer.
- **A calmer markdown viewer.** The scrollbar sits at the pane's edge, colours follow the theme, lists
  show their markers, and the text has a size of its own.
- **No repeated copies.** A tab switch or a reconnect no longer copies the terminal's last OSC 52
  text again.

### Added

- **Ctrl+Alt+N opens a new editor tab** (a note) and **Ctrl+Alt+Shift+N a new terminal tab**, with
  no chooser. In a review the same chords are still next and previous file. Both are in the command
  palette, the keybindings panel and Tips, and either can be rebound.
- **App shortcuts work inside a proxied web page.** With focus in a `localhost` page shown through
  palmux's proxy, Ctrl+Alt+D (dictation) and every other app chord now run. A cross-origin site and
  an `/artifacts/` page keep their keys: the browser lets no page listen to another origin's keyboard.
- **Retry in the tmux picker.** When tmux cannot list its sessions, the picker says why ("Could not
  list tmux sessions: <reason>.") and offers Retry.
- **PDF, audio and video files open in a viewer.** A PDF is drawn page by page, fitted to the pane,
  with a page count, a reload button and a password prompt; audio and video play with the browser's
  own controls and seek. A 78 MB PDF draws its first page after about 5 MB, because only the
  bytes a page needs are fetched. `palmux open` opens these files whatever their size (other files
  keep the editor limit). The PDF viewer shows no text layer, annotations, forms or search. It uses
  pdf.js's compatibility build, so a browser a release or two behind draws PDFs too; on a phone a very
  tall page is drawn at a lower resolution instead of blank. A viewer that failed to load for a
  passing reason (a dropped connection) is tried again for the next PDF you open; one that failed
  because the client was rebuilt since the window loaded needs the window reloaded (Settings › Reload
  app). The kind comes from the file's own name: a dotfile such as `.pdf` opens in the editor.
- **A file palmux cannot show says so.** A binary file, a file that is not UTF-8, one over the
  editor limit, or a viewer that fails now shows "palmux cannot show this file" with the reason and
  a **Download** button, instead of an empty editor. Download takes the file exactly as named:
  `report[1].zip` no longer fetches `report1.zip`.
- **Click the path above a file to move around.** The path in a file's header is now a row of
  crumbs. Each crumb opens a menu of its folder (the file's own crumb lists the files beside it),
  with the folders first and the Explorer's file icons. Pick a folder to look inside it and use the
  `‹` item at the top to go back up; pick a file to open it in the pane's preview tab, as an Explorer
  click does. It works with the keyboard (Tab to a crumb, Enter, arrow keys, Escape), on a phone, in
  a markdown tab's header and for every kind of file, and it opens the file in the pane whose menu
  you used. On a phone a tap on a crumb opens its menu and a swipe scrolls the path. A menu closes
  when you switch to another tab. A path holding `..` is shown as plain text,
  since after a symbolic link it is not the folder its name suggests.
- **An open file follows the disk.** When an agent or a shell changes a file you have open, its tab
  shows the new text within about two seconds, with the cursor, selection and scroll where they were, and
  without marking the file edited or saving it. A markdown tab and a `.md` file's Read view redraw in place
  (no "Loading…", no jump); an image reloads; a PDF opens again; audio and video reload once they are
  paused, at the same position. An image, a PDF or a clip loads the version just checked, so one that
  changed while its tab was hidden shows as it is now, and one that could not be shown (caught half
  written) is shown once the file changes again. A tab you cannot see, or a hidden window, asks nothing,
  and it checks at once when you come back. If you have unsaved edits when the file changes, they are
  never replaced: the header says "Changed on disk" with **Reload** (discard my edits) and **Overwrite**
  (save mine), in Read as well as Edit, and one runs at a time. Notes are not followed.
- **A text size for the markdown viewer.** A `−` and `+` pair in a markdown tab's header (and in a
  `.md` file's header while it is shown as Read) changes the size, and Settings has a **Markdown font
  size** row under Code font size. It is saved on this device only, shared by its windows, and once
  set it no longer follows the terminal's size; clearing the row goes back to following it.

### Changed

- **A chosen tab takes the keyboard.** Clicking a tab pill, creating a tab from the New-tab chooser
  or with Ctrl+Alt+N / Ctrl+Alt+Shift+N puts the cursor in it: a terminal's prompt or the editor.
  Switching between two terminals no longer needs a second click. Opens from the Explorer, Source
  Control and the CLI leave focus in the list, as before, and so does the phone.
- **The markdown viewer scrolls at the edge of the pane.** The scrollbar used to sit beside the
  reading column, hundreds of pixels in from the right on a wide window. The text keeps its centred
  column.
- **Markdown colours follow the theme.** Headings, links, inline code, quotes, table headers and task
  checkboxes use the theme's colours. Level 1 and 2 headings take the accent; level 3 to 6 take the
  text colour (3 and 4 were accent, 5 and 6 secondary text); inline code is a chip with a code colour
  that stays readable on light themes; a link darkens a step when hovered.
- **Fonts load on demand.** The app registers your `~/.fonts` faces without downloading them and
  fetches only the faces the terminal draws with (regular, bold, italic, bold italic). Measured on
  the owner's host: every load used to fetch 112 faces, 273 MB.

### Fixed

- **A save no longer overwrites a file that changed on disk.** A save used to replace whatever the file
  held, so an autosave could silently undo what an agent had just written. The editor now sends the
  version it read, the server answers 412 when the file moved on, and the header offers Reload or
  Overwrite instead. The version includes the file's change time, so a rewrite of the same length that
  put the old modification time back is caught too, and a save through a link that was repointed while
  it was written is refused instead of replacing the file the link used to name.
- **A save's temporary file is yours alone while it is written.** It was created with the default mode,
  so the text of a private file was readable by others until the file's own mode was put on it.
- **A binary file no longer opens as garbage in the editor.** A file with NUL bytes or invalid UTF-8
  used to open in the editor, and one save rewrote every invalid byte. The server now refuses it
  (415) and the pane shows the panel above.
- **"No tmux sessions running" over live sessions.** Any tmux failure (a timeout, `server exited
  unexpectedly`, a socket palmux may not open) read as an empty server; the picker showed that over
  23 live sessions. Only tmux's own "no server" messages mean empty now. A failed request is an
  error too, never "tmux is not installed".
- **Markdown lists show their bullets and numbers.** Lists in the markdown viewer drew no markers at
  all; bulleted lists now show discs and circles and numbered lists show their numbers.
- **A copy from the terminal no longer repeats.** After a copy with OSC 52 (Claude Code `/copy`,
  `dr copy`, `cat file | dr copy`), switching tabs and back, or a reconnect, copied the same text again,
  and on a phone the keyboard animated each time. A replay of the terminal's history never writes the
  clipboard now; a copy you make afterwards still does.
- **A file opened under another spelling of its path finds its tab.** Opening `/work/notes.md`
  while `/work/./notes.md` was open made a second editor over the same file, and the last save won.
  A path with `..` keeps its own tab: through a symbolic link, `/work/link/../notes.md` can be
  another file than `/work/notes.md`.
- **A link in a `.md` file's Read view no longer turns that tab into the linked file.** With A.md
  and B.md both open, following A's link to B put a second editor over B. The link now opens like an
  Explorer click: B's own tab if it has one, else the pane's preview tab.
- **A `.md` file's Read view shows the file its editor edits.** For a path through a symbolic link
  and `..`, Read showed the file the name collapses to and Edit the one the link leads to.
- **Saving a file that starts with a byte-order mark keeps it.** The editor dropped the BOM on the
  first save, rewriting the file's first bytes.
- **Keys reaching a hidden web page.** A shortcut typed inside a web page that switched tabs left
  focus in the hidden page, and the next keys went to it. A web pane now gives up focus when it is
  hidden.
- **Two files saved at once in one folder keep their own text.** Two edited files of the same length
  in one folder, saved together (as happens when the window is hidden), could each end up with the
  other's text, or one save failed. Each save now writes through a temporary file of its own.
- **Copy last command output after a tab switch.** After switching from a terminal that had marked
  its commands to one that had not, Copy last command output copied the new terminal's lines at the
  old terminal's positions. A switch now forgets the old terminal's command output.

### Upgrade notes

- **One server restart covers every server-side part of this release.** A restart costs every live
  terminal, so choose the moment. Until it happens, these behave as in 1.3.0:
  - the tmux picker's error and Retry;
  - the PDF, audio and video viewers, which read `/file-raw` (a new client shows these files with
    "this needs a newer palmux server (restart it)"; images keep working);
  - the literal Download, `/file-download` (no Download button is offered);
  - the editor's refusal of a binary or non-UTF-8 file (415), and `/file` reading at most the size
    limit from the file it checked;
  - `palmux open` of a PDF, audio or video file larger than the editor limit;
  - a file whose reported size is wrong (`/proc/self/cmdline` reports 0, some sysfs files 4096)
    downloading whole;
  - `palmux open --wait` on a file whose tab is stored under another spelling of its path;
  - a `.md` file's Read view reading a path through a symbolic link and `..` as its editor does
    (`/md-file`);
  - two files saved at once in one folder keeping their own text;
  - `/md-file` and `/file-image` reading the very file they checked (the size limit on what is read,
    and a name replaced in between);
  - open files following the disk, and the conflict header on a save, which need the server's ETags
    and its 412 on a stale save (a new client polls nothing and sends no `If-Match` until it runs).
- **Everything else is client-only.** Rebuild the client and reload each window: the two new
  shortcuts, a chosen tab taking the keyboard, app shortcuts in a proxied page, the breadcrumbs, the
  markdown viewer's size, colours, scrolling and lists, fonts on demand, the copy that no longer
  repeats, the hidden web page's focus, links in a Read view opening as files, and the PDF viewer's
  compatibility build, phone limit and retry. The markdown size lives in its own key
  (`palmux-markdown-font-size`) in this device's `localStorage`, never in `settings.json`.
- **Serve the whole client directory, not only `index.html` and `assets/`.** The build now copies
  pdf.js's data files to `pdfjs/` next to the app.

## [1.3.0] — 2026-11-12

Preview tabs like VS Code's, Source Control actions on every row (stage, unstage and discard, each
with Undo), and a `palmux` CLI that drives the window from any terminal: open files, show a port,
add a project, export review comments for an agent.

### Highlights

- **Preview tabs.** A file you open from the Explorer or Source Control lands in the pane's preview
  tab (italic title). The next one replaces it, so browsing ten files leaves one tab. Edit, save,
  double-click or Keep open makes it a normal tab.
- **One file's diff per click.** A Source Control click opens that file's review in the preview tab.
  Reviewed and next file move through the group in the same tab. The whole-group review opens from
  the group header.
- **Row actions in Source Control.** Stage, Unstage and Discard on each file and folder, inline on
  hover or from a right-click or long-press menu, each with Undo.
- **The `palmux` CLI.** `open` (with `file:line` and `--wait` for `GIT_EDITOR`), `web`, `git`,
  `comments` and `status`.

### Added

- **Preview tabs.** Explorer opens, Source Control clicks and Open file actions are previews; a
  terminal never is. The preview state is shared by every window and device and survives a restart.
  A preview is replaced in place, in one step: no tab flashes in or out. A tab with unsaved text is
  never replaced.
- **Keep open** in the desktop tab menu and the phone's tab sheet pins a preview.
- **Single-file review.** `<name> (Changes)` / `(Staged)`, with `n / N` for its place in the group,
  next and previous file, "No more files" at the end and "No longer changed" when the file leaves
  the group. An **Open review** button on each group header opens the continuous review.
- **Source Control row actions.** Changes: Open file, Stage, Discard (file); Stage all, Discard all
  (folder). Staged: Open file, Unstage (file); Unstage all (folder). Merge: Open file. Stage runs
  git's own `git add`, so line endings behave as in a terminal. Paths that need a git filter (LFS),
  a `working-tree-encoding` or `ident`, unmerged files, submodules and nested repositories are
  skipped and named in the result. Reviewed still stages exactly the version you read.
- **Discard with Undo.** Discard returns a file to its staged version, or deletes it when it is
  untracked, after a confirm that names the files. A file that changed after you confirmed is
  skipped. Undo is in the toast for 6 seconds and in the project bar ("Undo last discard") for 10
  minutes, and it puts the bytes back only if every file is still as the discard left it.
- **Undo for Stage and Unstage** from the list, in the same toast the review uses.
- **A review header that stays.** On a desktop the current-file bar above the review shows the
  file's state, line counts, Reviewed or Unstage and Open file, however far you scroll.
- **Alt+Z toggles word wrap** in the focused editor or review. On a terminal it still reaches the
  shell. An "Editor word wrap" switch in Settings sets the default per device.
- **`palmux open <file>...`.** Run it in a palmux terminal and the window opens each file as a
  pinned editor tab, showing the last one. A file already open is selected. A missing file, a
  folder or a file over the editor limit is refused with its reason. Like `palmux git`, it exits 1
  when no palmux window answers within 3 seconds.
- **`palmux open file:line[:col]`.** Opens the file with the cursor on that line and column, the
  form compilers and agents print. A file whose own name ends in `:N` still opens as itself.
- **`palmux open --wait`.** Returns once every tab it opened is closed, so `palmux open --wait` can be
  your `core.editor` / `GIT_EDITOR`.
- **`palmux web <port | url>`.** Shows a port on the palmux machine or an http(s) url in a web tab.
- **`palmux status`.** Prints the CLI's and the server's versions, the server's address, and the
  palmux terminal and window the shell is in.
- **`palmux -v` / `--version`**, `-h` / `--help` after any command, and `--` before a path that
  starts with `-`. An unknown option is an error (exit 2).
- **`palmux git`.** From any folder inside a git work tree, the window adds that work tree to
  Source Control, makes it the active project and opens Source Control.
- **`palmux comments`.** Prints the work tree's review comments as markdown for an agent such as
  Claude Code. It needs no palmux terminal and changes nothing.
- **An agent-ready comment document.** Copy comments now opens with an instruction to address the
  comments, and each comment is headed `<path>:L<start>-L<end> (<side>)`.
- **Copy comments everywhere.** A labelled Copy comments button in the review's top bar (in View
  options on a narrow pane) and in Source Control, and a per-file copy on each file header that has
  comments.
- **Resolve and Clear all.** Resolve removes a comment without asking and offers Undo. Clear all
  deletes every comment of the project after one confirmation that names the count.

### Changed

- **A Source Control click opens one file's diff**, not the whole group scrolled to that file.
- **A double-click on a preview tab pins it.** A double-click on a pinned tab still renames it.
- **Editor wrap is a setting** (on by default) where it was always on.
- **Denser Source Control rows on a desktop**: 24px rows and an 8px indent per level, as on a phone.
- **Tab colours are fifteen named colours** that follow the theme: white, gray, pink, magenta,
  purple, blue, light-blue, cyan, green, lime, yellow, orange, red, crimson-red and black, in one
  row. The normal/bright split is gone. Tabs and groups coloured before keep their colour.
- **A tab's colour is a bar on the pill's left edge**, dimmed on an inactive tab and full on the
  active one, where it was a dot.

### Upgrade notes

- **Restart the server** (`yarn service:update` or `systemctl --user restart palmux`). A restart ends
  open terminals; tmux sessions survive it. Until then:
  - every open is a normal tab and a Source Control click opens the whole-group review;
  - the list shows no row actions and no Undo last discard;
  - the CLI says the server predates every command but `palmux download`, which keeps working;
  - Clear all answers an error.
- **Reload every open window** after the restart. A window still on the 1.2 bundle shows a
  single-file review as "This review has no valid address." until it reloads.
- **Rollback.** Going back to 1.2.x turns preview tabs into normal tabs. A Discard Undo does not
  survive a restart.

## [1.2.0] — 2026-10-30

Source Control with a full review pane, a desktop content area split into panes like VS Code's
editor groups, and real detached windows you can drag tabs between. The phone layout is denser
throughout. Each feature shipped as reviewed batches, with an independent plan review, a build, a
fresh code inspection and a browser end-to-end pass before it went live.

### Highlights

- **Source Control.** Add a git project, see its Staged and Changes files, and read them in one
  continuous diff. Comment on lines, then tap Reviewed to stage exactly what you saw.
- **Panes.** Drag a tab to the edge of a pane to split it. Panes nest in rows and columns, each
  with its own tab strip, and the layout survives a reload.
- **Detached windows.** "Open in new window" moves the tab into a window of its own with the same
  panes. Drag tabs between windows, and closing a window gives its tabs back.
- **A denser phone.** The drawer is narrower, its rows are compact, and the review pane fits more
  code on screen.

### Added

- **Source Control view.** A rail entry on desktop (Ctrl+Alt+G) and a fourth drawer segment on a
  phone. You add projects by path; the view shows only the one you select and stays idle when
  hidden. Files are grouped as Merge, Staged and Changes, as a folder tree by default or as a flat
  list. Which folders you collapse is remembered per device. Reading status never takes git's
  index lock, so it cannot get in the way of your own git, lazygit or editor.
- **Review pane.** Choosing a file opens a review tab of its whole group, scrolled to that file.
  It has side-by-side and unified layouts, git's four diff algorithms, word wrap, syntax colour in
  your theme and highlighted changed words. It stays fast on thousands of changed lines and keeps
  your place when the file changes on disk.
- **Review keys.** Ctrl+Alt+J and Ctrl+Alt+Shift+J step through changes, Ctrl+Alt+N and
  Ctrl+Alt+Shift+N step through files, and Ctrl+Alt+Enter marks a file reviewed.
- **Reviewed and Unstage.** Reviewed stages the exact version the review showed and moves on to
  the next file. In a Staged review the same action is Unstage. Both offer a 6-second Undo that
  restores the index entry exactly, and a file that changed since you looked is never staged.
- **Line comments.** Comment on a line or a range on either side of a diff, like a pull request
  review. Comments are stored per project under `~/.config/palmux/.cache/`, never in the
  repository, follow their code when the file changes, sync between windows within 2 seconds, and
  copy out as one markdown document.
- **Mobile review bar.** While a review is open on a phone, a bar with Files, previous file, next
  file and Reviewed (or Unstage) replaces the extra-keys bar. Right to left still opens the drawer;
  left to right goes back to the tab you came from.
- **Editor groups (desktop).** The content area is a tree of panes with draggable sashes. Drag a
  tab over a pane to see where it lands: an edge makes a new pane on that side, the centre or
  another pane's strip moves the tab there. Split right (Ctrl+Shift+D) and Split down
  (Ctrl+Shift+E) are in the tab menu. New tabs open in the focused pane.
- **Detached windows (desktop).** "Open in new window" moves the tab into a window with its own
  panes, strips and `+`. Inside it, the tab menu offers "Move to main window". Tabs drag between
  any two palmux windows of the same browser, onto a strip, a pane's centre, a pane's edge or the
  New-tab page. Every main window, on every device, hides tabs a detached window holds.
- **Code font size.** Settings › Appearance › Code font size sets the review's and the editor's
  size on this device, apart from the terminal's. The review also has a − and + stepper for it.
- **Download from `~/`.** The Download prompt and `GET /download` accept a path or glob that
  starts with `~/` (or a bare `~`), read as the server's `$HOME`.
- **`palmux download`.** Run `palmux download <path>...` in a palmux terminal, tmux included, and
  the window showing that terminal downloads the files. Relative paths, `~/`, folders and quoted
  globs work. Link `scripts/palmux` onto your PATH to get the command.

### Changed

- **No topbar on desktop.** Each pane draws its own tab strip, and the app menu is the first
  control of the dock rail.
- **Mobile drawer.** It now takes three quarters of the width, at most 340px. The top row is the
  view switcher (Sessions, Explorer, Source Control, Dictation) with the Settings gear at its end;
  the Close button is gone, and the drawer closes with the scrim, a swipe or Escape. Session rows
  are 28px tall with 12px titles.
- **Compact review on a phone.** A hunk has one divider row that carries its hidden-lines count,
  its controls and its heading, and file headers are shorter. Changed-file rows in Source Control
  are 24px with a smaller indent.
- **Editor font size.** Once you set a code font size, the editor follows it instead of the
  terminal's size.
- **Rail order.** New tab, Explorer, Source Control, Dictation, Upload, Download, with Settings
  pinned to the bottom.

### Fixed

- **Older windows no longer erase newer settings.** A settings save now merges into what is
  stored, so a window still running an older build cannot drop settings it does not know, such as
  the Match system theme slots. The 1.1.0 upgrade note asking you to reload every window first no
  longer applies.
- **No false "Opened somewhere else."** A slow connection that was replaced no longer delivers a
  late takeover notice to the pane that replaced it, and moving a tab between windows never shows
  the notice.
- **Editor theme.** An open editor and every review repaint when the theme changes, and nothing
  recolours when a reconnect sends the same palette.

### Removed

- **The fused split pill.** Split pairings, slot eject, divider swap, the rotate handle and the
  `toggleSplitOrientation` keybinding are replaced by panes. A saved split is ignored and a fresh
  layout starts with one pane.
- **The old pop-out.** The single-tab pop-out window, its return bar and its Take back are
  replaced by detached windows. `/popout/<id>` and `/<id>?popout=1` still work and open a detached
  window holding that tab.

### Upgrade notes

- **Restart the server.** Source Control, detached windows and the settings merge are
  server-side and take effect after a restart (`yarn service:update` or
  `systemctl --user restart palmux`). A restart ends open terminals; tmux sessions survive it.
  "Open in new window" stays hidden until the client sees a server that supports it.
- **Panes start fresh.** The first desktop load after the upgrade opens one pane holding every
  tab. The layout is kept per window from then on.
- **Known limits.**
  - A detached window left open on an idle computer keeps hiding its tabs from your phone until
    you close it.
  - Deleting `~/.config/palmux/.cache/` resets the comment revision, and another open window may
    ignore new comments until it reloads.
  - Two windows that create a terminal in the same instant can pick the same id; one of them then
    offers Take back for a tab nobody else holds.

## [1.1.0] — 2026-10-25

A full UI rework for desktop and mobile, a safer file API, and voice dictation that works with
more providers. The rework shipped as twelve reviewed batches. Each batch had an independent plan
review, a build, and a fresh code inspection before it went live.

### Highlights

- **Tabs are pills.** You can tell the active tab, a split and a group apart at a glance.
- **Settings are grouped cards.** Every control lines up on one column at one height.
- **A redesigned mobile drawer.** It opens full-height, reorders with long-press drag, and
  closes with a swipe.
- **Automatic theme.** Pick one theme for dark mode and one for light, and each device follows
  its own system setting.
- **The installed app remembers where you were.** That includes the last tab and the folders you
  had open in the Explorer.
- **Safer file operations.** The server no longer trims paths, so deleting `report ` (trailing
  space) can never delete `report`, and it refuses relative paths outright.

### Added

- **Theme follows the system.** Settings › Theme has a "Fixed | Match system" switch. In Match
  system you choose a theme for dark and a theme for light, and each device switches live with
  its own system setting. The tmux and Claude Code theme exports follow a real system switch, or
  a pick or import for the mode currently on screen.
- **In-place theme browser.** The Theme row opens a list inside the same dock or drawer. Every
  theme previews itself in its own palette, and a pick applies live while the list stays open.
  Import theme now lives at the top of this list.
- **App menu.** The topbar ends with a menu button, centred above the sidebar rail, holding
  Settings, Tips and Reload app.
- **Long-press drag in the mobile drawer.** Hold a row, then drag it to reorder, to join a group
  (drop on a group header) or to leave one (drop on the area below the list). A long press
  without moving opens the row menu, and a swipe left reveals Close.
- **Remembered Explorer state, per device.** The Explorer remembers which root sections (HOME and
  each pinned folder) and which folders inside them are open. The state survives closing the view,
  a reload and an app relaunch. HOME opens by itself only the first time on a device.
- **Last tab survives an app relaunch.** An installed PWA reopens on the tab you were last on.
  Two open windows still keep independent tabs.
- **Dictation providers.** Besides Gemini, dictation can use any OpenAI-compatible API (OpenRouter
  included) or Anthropic for the clean-up pass, with separate models for the audio and text passes.
- **Boot environment file.** `~/.config/palmux/env` holds `KEY=VALUE` lines loaded at every boot,
  under systemd too. Config values can refer to them with a `$` prefix, so API keys stay out of
  `config.json`.

### Changed

- **Tab strip.** Every tab is a bordered pill. The active pill has a raised fill and a ring, and a
  tab's colour is now a small dot instead of a tint. A group is a framed cluster with a filled
  chip, and a split pairing is one pill with a split glyph that stays visible when inactive.
- **Settings panel.** Sections are titled cards with one fixed control column, and every control
  is the same height: 28px on desktop, 36px on mobile. Long values end in an ellipsis with the full
  text on hover. Focus rings show for keyboard focus only. Font uses the same select as every other
  list. Editing `config.json` is a row at the end of the panel.
- **Mobile drawer.** It covers the full height, leaving a 44px strip to tap closed, over a dimmed
  scrim. The top row holds Settings (a gear), a Sessions | Explorer | Dictation switcher and Close.
  Session rows are pills, with the active row raised and ringed, and groups are framed clusters. The
  drawer keeps the soft keyboard: if it was up when you opened the drawer, it comes back when you
  close it, and the terminal resizes at most once.
- **Dock rail.** The order is New tab, Explorer, Dictation, then Upload and Download, with Settings
  pinned to the bottom. The rail is always shown on desktop.
- **Dictation history.** Each card has a header line (date and duration on the left, actions on
  the right) over the transcript at full width. Long transcripts are cut to four lines with a
  "Show more" button, and the scrubber appears under the text while a clip plays.
- **One visual scale.** Font sizes, spacing, radii and control heights come from one small set of
  tokens, enforced by a test. There are no off-scale values left in the client stylesheets.
- **Icons.** Emoji and text glyphs used as icons are replaced by one SVG icon set with a light,
  uniform stroke.
- **Motion.** Menus grow from where you opened them, kit buttons show a pressed state, and list
  rows fade and collapse their space when they leave instead of jumping.

### Fixed

- **Samsung keyboard.** On the Samsung keyboard, digits were sometimes typed twice. The soft
  keyboard now tracks committed text correctly.
- **Text selection.** After a mobile text selection, the keyboard no longer jumps closed and back
  open.
- **Drawer gestures.** A tap that redraws the screen under your finger, such as opening Settings
  or a scrim tap, no longer delivers a second, stray click to whatever appears there.
- **Keyboard access.** Buttons in the dashboard, the tab sheet and the new-tab chooser now respond
  to Enter, Space and assistive technology, not only to a pointer.
- **Focus.** Opening the theme list, the raw config editor or a drawer sub-view no longer loses
  focus or dismisses the soft keyboard.
- **Unsaved config.** Leaving Settings with unsaved `config.json` changes, or turning mobile mode
  on, now asks before discarding them.
- **Black band.** A black band under the terminal on desktop now paints in the terminal's own
  background colour.
- **Theme switch.** Hovering the selected segment of the drawer switcher no longer shows pale text
  on the accent fill.

### Security

- **File paths are used exactly as given.** `/files/list`, `/files/delete`, `/download`,
  `/md-file` and `/md-list` no longer trim the path, so an operation on a name that ends in a
  space never lands on its sibling. Previously, deleting the folder `report ` recursively deleted
  `report`.
- **Relative paths are refused.** The server checks that a path is absolute before resolving it.
  Previously a relative path was resolved against the server's working directory, so a relative
  delete could remove a directory inside the running checkout.

### Removed

- The "Sidebar rail" option. The desktop rail is always shown, and an old stored value is ignored.
- The "Dictation history" row in Settings, because the rail's Dictation entry covers it.
- The `palmux` wordmark in the topbar, replaced by the app menu.

### Upgrade notes

- **Restart the server.** The path-safety fixes are server-side and take effect after a restart
  (`yarn service:update` or `systemctl --user restart palmux`). A restart ends open terminals,
  and tmux sessions survive it.
- **Reload every open palmux window** (phone and desktop, Settings › Reload app) before you turn
  on Match system. An older window that saves settings would drop the new theme preferences.
- **Known limits.**
  - Two windows of one device changing Explorer folders in the same instant can bring back a
    folder's collapsed or deleted state.
  - Two devices saving settings in the same instant can leave the tmux and Claude export on the
    other device's theme until the next system switch.

## [1.0.1]

See the GitHub release for v1.0.1.

## [1.0.0]

Initial release.

[1.2.0]: https://github.com/jvPalma/palmux/releases/tag/v1.2.0
[1.1.0]: https://github.com/jvPalma/palmux/releases/tag/v1.1.0
[1.0.1]: https://github.com/jvPalma/palmux/releases/tag/v1.0.1
[1.0.0]: https://github.com/jvPalma/palmux/releases/tag/v1.0.0
