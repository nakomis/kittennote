# KittenNote — Apple apps

XcodeGen project: `project.yml` → `KittenNote.xcodeproj` (generated, not committed).

| Target / folder | What |
|---|---|
| `KittenNote/` | Multiplatform SwiftUI app (iOS, iPadOS, macOS 26), `com.nakomis.kittennote` |
| `KittenNoteShare/` | iOS share extension, `com.nakomis.kittennote.share` |
| `KittenNoteShared/` | Local Swift package: wire models, API client, Cognito auth, SQLite/FTS5 store, sync engine, attachment cache, WKWebView editor bridge. Tests run on macOS with `swift test` |
| `Config/` | Per-environment xcconfig (`*.base.xcconfig` committed; `Sandbox.xcconfig`/`Prod.xcconfig` generated from SSM) |
| `scripts/` | `set-config.sh`, `build-editor.sh`, `make-icons.sh` |
| `fastlane/` | `test` and `beta` (TestFlight) lanes |

Schemes: **KittenNote (Sandbox)** (Debug-Sandbox / Release-Sandbox) and **KittenNote** (Release = production).

App Group `group.com.nakomis.kittennote` (shared store + attachment cache) and keychain group
`$(AppIdentifierPrefix)com.nakomis.kittennote` (shared Cognito tokens) are shared by the app and the extension.

## Build and test

```bash
cd apple
(cd KittenNoteShared && swift test)       # the bulk of the coverage, no simulator needed
xcodegen generate
xcodebuild build -project KittenNote.xcodeproj -scheme "KittenNote (Sandbox)" \
  -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO
xcodebuild build -project KittenNote.xcodeproj -scheme "KittenNote (Sandbox)" \
  -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGNING_ALLOWED=NO
```

Unsigned builds have no keychain or App Group entitlements. The app copes: it falls back to the default
keychain group and to Application Support. Sharing tokens and the store with the extension needs a
signed build, though.

## Configuration

`Config/Sandbox.base.xcconfig` and `Config/Prod.base.xcconfig` set `KN_ENV`, `KN_API_URL`,
`KN_COGNITO_DOMAIN` and `KN_COGNITO_CLIENT_ID`, which are baked into both Info.plists. The committed client
id is a placeholder (sign-in says so). After the infra is deployed:

```bash
aws sso login --profile nakom.is-sandbox   # and nakom.is-admin for prod
scripts/set-config.sh                      # writes Config/Sandbox.xcconfig and Config/Prod.xcconfig
```

It reads `/kittennote/{env}/cognito/apple-client-id` and `/kittennote/{env}/cognito/login-domain`. The
generated files are gitignored. The `*.xcconfig.template` files show their shape. The Cognito app client
must allow the callback URL `kittennote://callback`, the authorisation-code grant and the
`openid email profile` scopes.

## Editor

The note editor is the web app's TipTap editor, built as a separate bundle (`web/editor-embed.html` →
`web/dist-editor/`) and hosted in a `WKWebView`. Both schemes run `scripts/build-editor.sh` as a build
pre-action (log: `$TMPDIR/kittennote-build-editor.log`). It runs `pnpm --filter kittennote-web build:embed`
when the web sources have changed, then rsyncs the bundle into
`KittenNoteShared/Sources/KittenNoteShared/Resources/editor/` (gitignored). It's a scheme pre-action rather
than a target build phase because Xcode copies package resources before any app build phase runs.

If there's no bundle, the app falls back to `Resources/placeholder/editor.html`. That's a **read-only**
renderer, so a build without the real editor can't damage a note's formatting. `KN_SKIP_EDITOR_BUILD=1`
skips the pnpm step.

Bridge: JS → Swift on `window.webkit.messageHandlers.kittennote` (`ready`, `change {doc, plainText}`,
`requestAttachment {id}`, `pickAttachment`, `openLink {href}`, `height {value}`). Swift → JS on
`window.kittennote` (`setDoc(doc, {readOnly})`, `setAttachmentUrl(id, url)`, `insertAttachment({...})`,
`focus()`, `exec(command)`). The editor is served from a `kn-editor://` scheme handler, because WebKit
won't load Vite's ES modules from `file://`. Attachments are served from `kn-attachment:<sha256>`, the
same URL the doc stores, by a handler that reads the local cache, so images work offline.
`setAttachmentUrl` is therefore always called with `kn-attachment:<id>`.

## Local store and sync

The store is SQLite through the system C API, not SwiftData. FTS5 gives ranked prefix search with
highlights, and two processes (app and extension) share the file in the App Group container under WAL. The
outbox is ordered and written in the same transaction as the edit. There's a fuller comment at the top of
`LocalStore.swift`.

- **Outbox:** `pending_ops` is pushed strictly in order. Create and update ops send the note's *current*
  state at push time, so a burst of edits costs one request. An update is re-queued behind any attachment
  upload it depends on, and the API never sees a reference to an unconfirmed attachment.
- **Push:** creates carry client ULIDs (a retry is idempotent). Updates carry the `baseVersion` they were
  edited from, and a stale one comes back as a server conflict copy, which is inserted as a new note.
  Notebooks created offline get provisional ids, remapped everywhere once the server assigns real ones.
- **Pull:** loops `GET /sync` until `hasMore` is false. Notebooks the server no longer returns are dropped
  (revoked or deleted), tombstones delete, and locally dirty notes are left for the push to reconcile.
- **When:** at launch, on foreground, every 60 s while active, 2 s after local edits, and when the network
  comes back. Failures back off from 5 s to 5 min. The share extension posts a Darwin notification and the
  running app syncs at once.

## App icon

```bash
scripts/make-icons.sh            # from docs/logo.png (or a path you pass)
```

iOS uses the logo full-bleed, cropped 24 px in on each side. iOS's own mask cuts deeper than the logo's
white corners, so none of the white shows. macOS doesn't mask icons, so the logo is cropped 64 px in and
drawn into Apple's 824 px rounded tile on a transparent canvas (`scripts/mac-icon-tile.swift`; sips can't
make alpha). The sign-in screen's `Logo` image comes from the same tile.

## TestFlight

```bash
cd apple && fastlane beta          # builds KittenNote (Release) for iOS, uploads to TestFlight
```

- The App Store Connect API key comes from env vars on CI, or locally from the `app-store-connect` keychain
  entries shared with Recipator and Lapcat.
- The version is read from SSM `/kittennote/prod/version` (profile `nakom.is-admin`, so `aws sso login`
  first), or pass `fastlane beta version:x.y.z`. The build number is the commit count.
- `Config/Prod.xcconfig` must exist (`scripts/set-config.sh prod`). The lane refuses to ship the
  placeholder client id.

### First-time setup (not done yet)

1. **App IDs and capabilities.** The first signed build (Xcode, automatic signing, team `62YFUFBSFX`)
   registers `com.nakomis.kittennote` and `com.nakomis.kittennote.share`. In the developer portal, confirm
   both have **App Groups** (`group.com.nakomis.kittennote`) and that the keychain sharing group matches.
2. **App Store Connect app record.** Create it by hand: the API can't create apps, and
   `upload_to_testflight` fails with `Couldn't find app 'com.nakomis.kittennote'` until it exists. Use
   New App, platforms iOS (and macOS if wanted), bundle id `com.nakomis.kittennote`, SKU `kittennote`.
   Note the app id here once created.
3. **Internal beta group.** Create a group (e.g. "Internal") covering all builds and add the testers.
   Without a group, a processed build sits at "Ready for beta testing" and never appears in the TestFlight
   app.
4. As with Lapcat, `fastlane pilot builds` is broken against the current API. To check processing, query
   `/v1/builds?filter[app]=<app id>&include=buildBetaDetail` directly with an ES256 JWT built from the
   keychain entries.

fastlane isn't installed on every machine (`brew install fastlane`).
