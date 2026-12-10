# dsh-tile-layout

Author: **nzlov**

[简体中文](<README.zh-CN.md>)

A session-tiling panel for DSH Web. Keep several complete native conversations side by side, with independent widths, ordering, plugins, and right sidebars.

<img src="docs/preview.webp" alt="DSH session-tiling preview with anonymized session titles and content" width="1200">

*Preview based on a user-provided screenshot. Session titles and other conversations have been redacted; this processed image is not evidence of a new browser test.*

## Installation

Requires DSH Web `>=0.2.2-rc.5 <0.3.0`.

### From npm

Open **Plugins → Add plugin** in the DSH sidebar, enter `dsh-tile-layout`, then install and enable it. Or run on the DSH host:

```sh
dsh plugin --profile web add dsh-tile-layout
```

Replace `web` if you use another profile. If DSH requests a restart, restart the Web service and refresh the browser.

### From GitHub

Open **Plugins → Add plugin** in the DSH sidebar and enter:

```text
git+https://github.com/nzlov/dsh-tile-layout.git#main
```

Install and enable the plugin. If DSH requests a restart, restart the Web service, then refresh the browser.

Alternatively, run this command on the DSH host:

```sh
dsh plugin --profile web add 'git+https://github.com/nzlov/dsh-tile-layout.git#main'
```

Replace `web` if you use another profile. This GitHub option follows the `main` branch; use the npm option above for the published package.

### From a local package

```sh
git clone https://github.com/nzlov/dsh-tile-layout.git
cd dsh-tile-layout
npm install --ignore-scripts --no-package-lock
npm run build
npm run check
npm test
npm pack
```

Enter the generated `.tgz` file's absolute path in **Plugins → Add plugin**, or install it on the DSH host:

```sh
dsh plugin --profile web add '/absolute/path/to/dsh-tile-layout-<version>.tgz'
```

Replace the placeholder with the actual archive path. If your browser runs on another machine, the path must be accessible to the DSH host.

## Usage and features

Open the session-tiling panel from the sidebar. The slim left rail has two vertically centered buttons:

- **＋ New conversation** uses the default workspace and prepends a card. It first tries a suitable, unoccupied blank session; otherwise it creates one. Occupied, running, retained, archived, and subagent sessions are excluded from reuse. Unsent drafts are kept. For legacy profiles without a registered default workspace, DSH's own Host default directory is used—not a guessed or fixed directory.
- **Choose sessions** opens a searchable modal to select conversations and adjust their order. Newly selected sessions are also prepended and revealed when the modal closes. Existing desktop cards stay mounted while the picker is open. The tile button in an ordinary conversation header can also add or remove that conversation.

### Layout

- **Desktop:** a single horizontal row, with each card at least **340 px** wide. Overflow scrolls horizontally; height fills the available area. Every card remembers its own pixel width. New cards without a saved width use the last committed manual resize width (380 px before any resize). Cards with a remembered width keep their own size. Adding, removing, or reordering cards does not redistribute the others' widths.
- **Resize and reorder:** drag a card's title handle to reorder. Each divider, including the trailing edge, resizes only the card to its left. Divider decoration appears on hover, focus, or drag. Double-click resets that card to **380 px**. There are no height handles.
- **Mobile:** one card at a time. Swipe through non-interactive conversation space, or use the previous/next buttons inside the title row. Inputs, menus, code blocks, and sidebars retain their own gestures.

### Native conversations and persistence

Each card renders a native conversation in the same DSH page, including its input, views, menus, and header actions. The card title shows its workspace and session hierarchy. The card’s right sidebar mounts when opened. Files, PDF, web, terminal, and other sidebar types depend on the corresponding installed plugins.

Selection, order, pixel widths, and current root-session bindings use `localStorage`. The active tiling-page marker uses tab-local `sessionStorage`: F5 restores the panel when it was active, without forcing it open after you deliberately leave. A blank that becomes a working session keeps its card identity while the saved root binding follows the actual session. Temporary subagent navigation does not replace that saved root.

Cards use transparent structural layers over one shared outer background and filter. Native input, menu, and dialog surfaces retain their backgrounds for readability. Subagent navigation stays inside its card. The toolbar’s main-view button opens the displayed session in the main conversation.

## Limits and lifecycle

- Ordinary conversation pages load the sidebar entry and header button. The first visit to Tile Layout loads the full panel. Leaving it releases the panel’s listeners and native-view integration.
- Cards load near the viewport. An idle card releases its view after 30 seconds offscreen. Running sessions, pending interactions, active right sidebars or terminals, and focused editors keep their view mounted.
- Mobile switching follows the same policy. Reopening a sleeping card restores persisted drafts. Its transient scroll position can reset.
- Layout preferences are browser-local, not cross-device synchronization.
- Closing a card only removes it from the layout: it does **not** delete, archive, or stop the session. Unselected blank sessions are filtered out of the picker; filtering and reuse are **not cleanup or deletion**. Reuse does not clear drafts.

## Development

After changing client sources or locale resources, run `npm run build`, `npm run check`, and `npm test` before packing. The generated [client.js](<client.js>) is the browser entry. It loads [client.panel.js](<client.panel.js>) on demand using the Host’s module loader. Both files must be tracked in Git and included in the npm package.

[MIT License](<LICENSE>) · Copyright © 2026 nzlov.
