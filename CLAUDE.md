# KittenNote

Personal Evernote replacement: rich-text notes with web, iOS and macOS apps, offline sync and shared notebooks.

Purr project: `KNOTE` (https://purr.nakomis.com). Branches/PRs carry the ref, e.g. `knote-4-enex-import`.

## Stack

- **Note format** — TipTap/ProseMirror JSON is canonical (`packages/core/src/doc.ts`). Every note row also
  stores `plainText` (for search and the MCP). ENML is converted to it on import (`packages/core/src/enml.ts`).
- **One editor everywhere** — the web uses TipTap directly. The Apple apps host the same editor, built by
  `web/` as a separate Vite entry (`web/editor-embed.html` → `web/dist-editor/`), inside a `WKWebView`.
  The bridge is `window.webkit.messageHandlers.kittennote` (editor → Swift) and `window.kittennote.*` (Swift → editor).
- **Multi-user, invite-only** — shared Cognito pool (`/nakomis-infra/{env}/cognito/user-pool-id`). Everything is
  owned by a Cognito `sub`. Notebooks can be shared per user as `read` or `write`. Accounts are created by hand
  with `admin-create-user`; there is no self sign-up.
- **Access control** — every handler resolves access through `infra/lambda/api/shared/access.ts`. Anything the caller
  cannot see answers **404, never 403**, so existence does not leak.
- **Data** — DynamoDB single table `kittennote-{env}` (see `docs/data-model.md`). S3 bucket
  `kittennote-attachments-{account}-{env}` holds attachments under `notebooks/{notebookId}/{sha256}`, uploaded by
  presigned PUT then confirmed with `POST /notes/{id}/attachments` (the API never trusts an unconfirmed upload).
- **Sync** — every write bumps a per-notebook change sequence. `GET /sync?cursor=` returns changes across all
  notebooks the caller can see; the cursor is an opaque map of notebookId → seq. Writes carry the `baseVersion`
  the client edited from; a mismatch makes the server keep both and return a **conflict copy**.
- **Search** — no OpenSearch (its floor is ~$175/month). Apps use SQLite FTS5 locally. The web calls
  `GET /search`, which scans the caller's `plainText` index rows (fine at thousands of notes — revisit beyond that).
- **Apple** — Swift/SwiftUI multiplatform (iOS + macOS), XcodeGen (`apple/project.yml`; the `.xcodeproj` is
  generated, not committed). Local SQLite store (FTS5 search, outbox) in the App Group container, shared with the iOS share extension. Team `62YFUFBSFX`,
  bundle `com.nakomis.kittennote`.
- **MCP** — `mcp/` is a stdio MCP server (TypeScript) calling the API with a Cognito refresh token, to be added
  to meta-mcp as `kittennote`.
- **Backend** — CDK TypeScript in `infra/`: HTTP API + Node Lambdas, JWT authoriser accepting the web, Apple
  and MCP client ids. The SPA sends the **ID token** (access tokens carry no `email`).
- **Reference implementations** — `~/repos/nakomis/lapcat` (web stack, XcodeGen, TestFlight),
  `~/repos/nakomis/nakostat` (CI/CD), `~/repos/nakomis/recipator` (iOS Cognito PKCE, ENEX).

## AWS credentials

- Sandbox: `AWS_PROFILE=nakom.is-sandbox` (account `975050268859`)
- Production: `AWS_PROFILE=nakom.is-admin` (account `637423226886`)
- Sandbox sign-in is `sandboxuser@nakomis.com`; a second sandbox user, `sandboxmum@nakomis.com`,
  stands in for the second real user when testing sharing.

## Repository layout

pnpm workspace at the root (`pnpm-workspace.yaml`): `packages/core`, `infra`, `web`, `cli`, `mcp`.

| Directory | Purpose |
|---|---|
| `packages/core/` | Shared types, TipTap doc helpers, ENML→doc converter, ENEX parser |
| `infra/` | CDK app and Lambda handlers |
| `web/` | Vite/React SPA, plus the embeddable editor bundle for the Apple apps |
| `cli/` | `kittennote` CLI — bulk ENEX import |
| `mcp/` | KittenNote MCP server |
| `apple/` | XcodeGen project: iOS + macOS app, share extension, `KittenNoteShared` Swift package |
| `docs/` | Logo, architecture diagrams, data model |

## Testing

- All TS packages: `pnpm -r test` from the root (Jest for infra, Vitest elsewhere; 70% coverage minimum)
- Web: `cd web && pnpm lint && pnpm typecheck && pnpm test && pnpm build`. Needs `src/config/config.json` —
  copy the template or run `scripts/set-config.sh localhost`; `pnpm dev` serves on port 3000.
- Apple: `cd apple/KittenNoteShared && swift test`, then
  `cd apple && xcodegen generate && xcodebuild build -project KittenNote.xcodeproj -scheme KittenNote -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO`

## Architecture diagrams

Source: `docs/architecture/kittennote.drawio` — SVG auto-regenerated on commit by `.githooks/pre-commit`.

```bash
git config core.hooksPath .githooks
```
