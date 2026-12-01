// swift-tools-version: 6.2
import PackageDescription

// Everything the KittenNote app and its share extension have in common: the wire models (mirroring
// packages/core/src/types.ts and doc.ts), the API client, Cognito auth, the SQLite store with FTS5
// search, the sync engine, the attachment cache and the WKWebView editor bridge.
//
// No third-party dependencies. Tests run on macOS with `swift test`.
let package = Package(
    name: "KittenNoteShared",
    platforms: [
        .iOS(.v26),
        .macOS(.v26),
    ],
    products: [
        .library(name: "KittenNoteShared", targets: ["KittenNoteShared"]),
    ],
    targets: [
        .target(
            name: "KittenNoteShared",
            // `Resources/placeholder/editor.html` is committed; `Resources/editor/` is the web team's
            // embeddable TipTap bundle, copied in by apple/scripts/build-editor.sh (gitignored).
            // `.copy` keeps the directory structure Vite's relative asset paths rely on. editor/ and
            // placeholder/ go to the bundle root: on iOS a bundle is flat, and a top-level folder named
            // "Resources" makes codesign mistake it for a macOS-style bundle ("bundle format unrecognized").
            resources: [.copy("Resources/editor"), .copy("Resources/placeholder")],
            linkerSettings: [.linkedLibrary("sqlite3")]
        ),
        .testTarget(
            name: "KittenNoteSharedTests",
            dependencies: ["KittenNoteShared"],
            resources: [.copy("Fixtures")]
        ),
    ],
    swiftLanguageModes: [.v6]
)
