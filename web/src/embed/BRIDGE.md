# Editor bridge (web ⇄ Swift)

The Apple apps host the same TipTap editor the web app uses, inside a `WKWebView`. It is built by

```bash
cd web && pnpm build:embed      # → web/dist-editor/
```

`dist-editor/` is self-contained: `editor-embed.html` plus `assets/` (relative paths, `base: './'`), one classic
deferred script (an IIFE — WKWebView will not load `type="module"` scripts from `file://`) and one stylesheet.
There is no auth and no network access: every API call (attachments included) is the host's job.

Load it with `loadFileURL(_:allowingReadAccessTo:)` pointing at `dist-editor/`. Appending `?toolbar=1` shows the
web app's formatting toolbar inside the view; by default it is hidden because the apps supply a native one.
The view follows `prefers-color-scheme` (light/dark) from the web view.

The editor renders **only the body** — no title field, no tags. The doc is the TipTap JSON in
`packages/core/src/doc.ts`; node and mark names stay within `NodeType` / `MarkType` there.

## Swift → editor: `window.kittennote`

Call with `evaluateJavaScript`. Pass JSON for objects (`JSONSerialization`), never string-concatenated user text.

| Call                                                            | Meaning                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setDoc(doc, { readOnly })`                                     | Replace the content with `doc`. `readOnly: true` makes the editor non-editable (a `read` share, a trashed note). This does **not** fire `change`, so loading a note never echoes back as an edit.                                                                                       |
| `setAttachmentUrl(id, url)`                                     | Answer a `requestAttachment`. `url` is anything an `<img>`/`<a>` can load: a presigned GET, or a local `file://` / custom-scheme URL for a cached copy. Cached for 14 minutes; if an image fails to load the editor asks again.                                                         |
| `insertAttachment({ id, mime, filename, width, height, size })` | Insert an attachment at the cursor, **after** the host has uploaded and confirmed it. `image/*` becomes an `image` node (`src = kn-attachment:<id>`, `alt = filename`); anything else becomes a `fileAttachment` chip (`href = kn-attachment:<id>`). `id` is the lowercase hex SHA-256. |
| `focus()`                                                       | Focus the editor.                                                                                                                                                                                                                                                                       |
| `exec(command)`                                                 | Run a formatting command: `exec('bold')`, or `exec({ name: 'link', arg: 'https://…' })` for commands with an argument.                                                                                                                                                                  |

`exec` commands: `bold`, `italic`, `underline`, `strike`, `code`, `highlight`, `subscript`, `superscript`,
`paragraph`, `heading1`, `heading2`, `heading3`, `bulletList`, `orderedList`, `taskList`, `blockquote`, `codeBlock`,
`horizontalRule`, `indent`, `outdent`, `table`, `addRowAfter`, `addColumnAfter`, `deleteRow`, `deleteColumn`,
`deleteTable`, `link` (needs `arg`; unsafe schemes such as `javascript:` are ignored), `unlink`, `undo`, `redo`.
Unknown names are ignored.

`window.kittennote` exists once the editor has posted `ready`; do not call it before that.

## Editor → Swift: `window.webkit.messageHandlers.kittennote.postMessage({ type, … })`

Register a `WKScriptMessageHandler` under the name `kittennote`. The body is a dictionary with a `type`:

| `type`              | Payload                                                             | When                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`             | —                                                                   | The editor has mounted and `window.kittennote` is installed. Send the first `setDoc` in response.                                                                            |
| `change`            | `doc` (TipTap JSON), `plainText` (string, as `plainTextOf` in core) | After user edits, debounced 300 ms (also flushed on blur). Not sent for `setDoc`. Save both: `plainText` feeds search.                                                       |
| `requestAttachment` | `id` (SHA-256 hex)                                                  | A node references `kn-attachment:<id>` and needs a URL. Reply with `setAttachmentUrl(id, url)`. Sent once per id until answered.                                             |
| `pickAttachment`    | —                                                                   | The user chose "attach" in the in-view toolbar (`?toolbar=1`). Show a picker, upload, confirm, then call `insertAttachment`.                                                 |
| `openLink`          | `href`                                                              | The user tapped a link, or a file chip (`href` is then `kn-attachment:<id>`). Open it natively (`SFSafariViewController` / quick-look). The web view never navigates itself. |
| `height`            | `height` (CSS px)                                                   | Content height changed (ResizeObserver); use to size the web view. Sent once at start-up too.                                                                                |

## Typical session

1. Host loads `editor-embed.html`; editor posts `ready`.
2. Host calls `setDoc(note.doc, { readOnly: role == .read })`.
3. Editor posts `requestAttachment` for each image; host replies with `setAttachmentUrl`.
4. User types; editor posts `change`; host persists `doc` + `plainText` (and the note's `baseVersion` logic is the host's — see `docs/api.md`).
5. User attaches a file; host hashes, uploads, confirms, then `insertAttachment`.

## Not handled over the bridge

Pasting or dropping files into the editor is ignored in the embed (the web app uploads them itself). The host should
intercept paste at the native layer if it wants image paste.
