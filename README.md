<img src="docs/logo.png" alt="KittenNote logo" width="200" align="right"/>

# KittenNote — your notes, your cloud, your cats

Personal Evernote replacement: rich-text notes with web, iOS and macOS apps, offline sync and shared notebooks.

## Support

If you find this useful, please consider buying me a coffee:

[![Donate with PayPal](https://www.paypalobjects.com/en_GB/i/btn/btn_donate_SM.gif)](https://www.paypal.com/donate?hosted_button_id=Q3BESC73EWVNN&custom=kittennote)

## Table of Contents

<!-- toc -->

- [What it does](#what-it-does)
- [Architecture Diagram](#architecture-diagram)
- [Repository Layout](#repository-layout)
- [Getting started](#getting-started)
  * [Importing from Evernote](#importing-from-evernote)
  * [MCP server](#mcp-server)
  * [Apple apps](#apple-apps)
- [Licence](#licence)
- [Architecture Diagrams](#architecture-diagrams)
- [Support](#support)

<!-- tocstop -->

## What it does

- Notebooks, tags and rich-text notes (headings, lists, checklists, tables, links, images, attachments)
- Full-text search
- Import from Evernote (`.enex` exports), keeping dates, tags, source URLs and attachments
- Multi-user and invite-only; notebooks can be shared read-only or read/write
- Offline-first iOS and macOS apps that sync when back online
- iOS share extension, so anything can be sent straight into a notebook
- An MCP server, so Claude can search and write notes

| Environment | URL |
|---|---|
| Production | https://kittennote.nakomis.com |
| Sandbox | https://kittennote.sandbox.nakomis.com |

## Architecture Diagram

![Architecture](docs/architecture/kittennote.svg)

## Repository Layout

| Directory | Purpose |
|---|---|
| `packages/core/` | Shared types, TipTap document helpers, Evernote ENML/ENEX conversion |
| `infra/` | AWS CDK app (DynamoDB, S3, HTTP API, Lambda, CloudFront, Cognito clients, CI role) |
| `web/` | Vite + React + TipTap web app, and the embeddable editor used by the Apple apps |
| `cli/` | `kittennote` CLI for bulk ENEX import |
| `mcp/` | KittenNote MCP server |
| `apple/` | SwiftUI app for iOS and macOS, plus the iOS share extension |
| `docs/` | Logo, architecture diagrams, data model |

## Getting started

```bash
pnpm install
pnpm -r test

# deploy the backend to sandbox
cd infra && pnpm deploy-sandbox

# run the web app locally against sandbox
cd web && ./scripts/set-config.sh localhost && pnpm dev
```

### Importing from Evernote

In the Evernote desktop app, right-click each notebook → **Export notebook…** → **ENEX**. Then:

```bash
pnpm --filter kittennote-cli start import --env sandbox ~/evernote/*.enex
```

Each `.enex` file becomes a notebook named after the file (a ` (53 notes)` suffix is dropped), or use
`--notebook NAME` to put everything in one. Sign in first:

```bash
# once per environment: opens the browser (Cognito, PKCE). Needs AWS credentials the first time
# only, to read the client id from SSM; the config is then cached in ~/.config/kittennote/{env}.json
# and the refresh token is kept in the macOS Keychain (service "kittennote").
pnpm --filter kittennote-cli start login --env sandbox

# parse only: prints counts (notes, resources, warnings, errors), never any note content
pnpm --filter kittennote-cli start import --dry-run ~/evernote/*.enex
```

Imports are idempotent: each note's id is derived from the file name, title and created date, so
re-running after a failure creates nothing twice. The summary ends with the failure count and the exit
code is non-zero if any note failed.

### MCP server

`mcp/` is a stdio MCP server. It uses the same refresh-token flow as the CLI and never opens a browser:
run `kittennote login --env prod` first (otherwise every tool answers with that instruction).

Tools: `search_notes`, `get_note` (as Markdown), `list_notebooks`, `list_notes`, `create_note`,
`update_note`, `tag_note`, `move_note`, `list_tags`. Notebook arguments accept a name
(case-insensitive) or an id. `update_note` edits against the note's current version and reports a
conflict copy if the server made one.

Add it to meta-mcp (`mcps/meta-mcp/config.toml`):

```toml
[[mcps]]
name = "kittennote"
description = "KittenNote notes (kittennote.nakomis.com): search, read, create and tag notes"
command = ["/Users/martinmu_1/repos/nakomis/kittennote/mcp/kittennote-mcp-launch.sh"]
env = {KITTENNOTE_ENV = "prod"}
```

### Apple apps

```bash
cd apple
(cd KittenNoteShared && swift test)
scripts/set-config.sh            # Cognito client ids from SSM (after the backend is deployed)
xcodegen generate && open KittenNote.xcodeproj
```

Run the **KittenNote (Sandbox)** scheme on a Mac or an iPhone/iPad simulator. See
[`apple/README.md`](apple/README.md) for configuration, the embedded editor, sync and TestFlight.

## Licence

KittenNote is dedicated to the public domain under [CC0 1.0](LICENSE). The third-party packages it
ships keep their own (all permissive) licences, reproduced in
[LICENSE-external.txt](LICENSE-external.txt). Regenerate that file with
`node scripts/third-party-licences.mjs`; CI fails if a dependency's licence isn't on its allow-list.

## Architecture Diagrams

`docs/architecture/kittennote.drawio` is the source for the diagram above.
The SVG is auto-regenerated on commit by the pre-commit hook in `.githooks/pre-commit`.

To activate the hook after cloning:

```bash
git config core.hooksPath .githooks
```

## Support

If you find this useful, please consider buying me a coffee:

[![Donate with PayPal](https://www.paypalobjects.com/en_GB/i/btn/btn_donate_SM.gif)](https://www.paypal.com/donate?hosted_button_id=Q3BESC73EWVNN&custom=kittennote)
