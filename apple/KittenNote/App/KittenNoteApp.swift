import KittenNoteShared
import SwiftUI

@main
struct KittenNoteApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .task { await model.restore() }
                .onChange(of: scenePhase) { _, phase in
                    Task { await model.setActive(phase == .active) }
                }
        }
        .commands { KittenNoteCommands(model: model) }
        #if os(macOS)
            .defaultSize(width: 1100, height: 720)
        #endif

        #if os(macOS)
            Settings {
                SettingsView()
                    .environment(model)
                    .frame(width: 460)
            }
        #endif
    }
}

/// Menu commands (macOS menu bar; also hardware-keyboard shortcuts on iPad).
struct KittenNoteCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Note") { model.newNoteRequest += 1 }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!model.isSignedIn)
            Button("New Notebook…") { model.newNotebookRequest += 1 }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .disabled(!model.isSignedIn)
        }
        CommandGroup(after: .textEditing) {
            Button("Search Notes") { model.searchFocusRequest += 1 }
                .keyboardShortcut("f", modifiers: .command)
                .disabled(!model.isSignedIn)
        }
        CommandGroup(after: .sidebar) {
            Button("Sync Now") { Task { await model.syncNow() } }
                .keyboardShortcut("r", modifiers: .command)
                .disabled(!model.isSignedIn)
        }
    }
}
