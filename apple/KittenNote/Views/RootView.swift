import KittenNoteShared
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if model.isRestoring {
                ProgressView().controlSize(.large)
            } else if model.isSignedIn {
                MainView()
            } else {
                SignInView()
            }
        }
        .alert(
            "Something went wrong",
            isPresented: Binding(get: { model.lastError != nil }, set: { if !$0 { model.lastError = nil } })
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.lastError ?? "")
        }
    }
}

struct SignInView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Image("Logo")
                .resizable()
                .scaledToFit()
                .frame(width: 160, height: 160)
                .accessibilityHidden(true)
            VStack(spacing: 8) {
                Text("KittenNote").font(.largeTitle.bold())
                Text("Your notes, on every device — even offline.")
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button {
                Task { await model.signIn(using: webAuthenticationSession) }
            } label: {
                if model.isSigningIn {
                    ProgressView().frame(maxWidth: 240)
                } else {
                    Text("Sign in").frame(maxWidth: 240)
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(model.isSigningIn)

            if let error = model.signInError {
                Text(error)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 360)
            }
            Spacer()
            if model.environment.isSandbox {
                Label("Sandbox", systemImage: "testtube.2")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Three columns on macOS and iPad; a navigation stack on iPhone.
struct MainView: View {
    @Environment(AppModel.self) private var model
    @State private var showNewNotebook = false

    private var isPhone: Bool {
        #if os(iOS)
            UIDevice.current.userInterfaceIdiom == .phone
        #else
            false
        #endif
    }

    var body: some View {
        Group {
            if isPhone {
                PhoneNavigation()
            } else {
                SplitNavigation()
            }
        }
        .onChange(of: model.newNoteRequest) { model.newNote() }
        .onChange(of: model.newNotebookRequest) { showNewNotebook = true }
        .sheet(isPresented: $showNewNotebook) {
            NameSheet(title: "New Notebook", actionTitle: "Create") { model.newNotebook(named: $0) }
        }
    }
}

struct SplitNavigation: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationSplitView {
            SidebarView(selection: $model.selection)
        } content: {
            if let item = model.selection {
                NoteListView(item: item, selectedNoteId: $model.selectedNoteId, pushes: false)
                    .id(item)
            } else {
                ContentUnavailableView("Choose a notebook", systemImage: "books.vertical")
            }
        } detail: {
            if let id = model.selectedNoteId {
                NoteDetailView(noteId: id).id(id)
            } else {
                ContentUnavailableView("No Note Selected", systemImage: "note.text", description: Text("Pick a note, or press ⌘N for a new one."))
            }
        }
        .onChange(of: model.selection) { model.selectedNoteId = nil }
    }
}

/// iPhone: sidebar → list → note, pushed on a stack.
struct PhoneNavigation: View {
    @Environment(AppModel.self) private var model
    @State private var path = NavigationPath()

    var body: some View {
        NavigationStack(path: $path) {
            SidebarView(selection: nil)
                .navigationDestination(for: SidebarItem.self) { item in
                    NoteListView(item: item, selectedNoteId: .constant(nil), pushes: true)
                }
                .navigationDestination(for: NoteRoute.self) { route in
                    NoteDetailView(noteId: route.id)
                }
        }
        .onChange(of: model.selectedNoteId) { _, id in
            // ⌘N or "New note" sets the selection: push it.
            if let id {
                path.append(NoteRoute(id: id))
                model.selectedNoteId = nil
            }
        }
    }
}

struct NoteRoute: Hashable { let id: String }

/// A small sheet asking for a name (new notebook, rename).
struct NameSheet: View {
    let title: String
    let actionTitle: String
    var initial = ""
    let onCommit: (String) -> Void
    @State private var name = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                TextField("Name", text: $name)
                    .onSubmit(commit)
            }
            .formStyle(.grouped)
            .navigationTitle(title)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(actionTitle, action: commit)
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .onAppear { name = initial }
        #if os(macOS)
            .frame(minWidth: 360, minHeight: 160)
        #endif
    }

    private func commit() {
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        onCommit(name)
        dismiss()
    }
}
