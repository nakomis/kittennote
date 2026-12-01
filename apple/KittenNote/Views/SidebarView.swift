import KittenNoteShared
import SwiftUI

/// Library, notebooks (with counts), tags. Rows are value links: in the split view they drive the
/// list selection, on iPhone they push.
struct SidebarView: View {
    @Environment(AppModel.self) private var model
    var selection: Binding<SidebarItem?>?

    @State private var notebooks: [LocalNotebook] = []
    @State private var tags: [TagCount] = []
    @State private var counts: (all: Int, shared: Int, trash: Int) = (0, 0, 0)
    @State private var renaming: LocalNotebook?
    @State private var sharing: LocalNotebook?
    @State private var deleting: LocalNotebook?
    @State private var showNewNotebook = false

    var body: some View {
        Group {
            if let selection {
                List(selection: selection) { content }
            } else {
                List { content }
            }
        }
        .navigationTitle("KittenNote")
        #if os(macOS)
            .navigationSplitViewColumnWidth(min: 200, ideal: 230)
        #endif
        .toolbar {
            ToolbarItem {
                Button { showNewNotebook = true } label: { Label("New Notebook", systemImage: "folder.badge.plus") }
            }
            #if os(iOS)
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink { SettingsView() } label: { Label("Settings", systemImage: "gearshape") }
                }
            #endif
        }
        // A bottom inset rather than a .bottomBar toolbar item: on iOS 26 the toolbar squeezes the
        // item into a small glass capsule and truncates "Synced" to "S…".
        .safeAreaInset(edge: .bottom) {
            SyncStatusView()
                .fixedSize()
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .refreshable { await model.syncNow() }
        .task(id: model.dataVersion) { reload() }
        .sheet(item: $renaming) { nb in
            NameSheet(title: "Rename Notebook", actionTitle: "Rename", initial: nb.name) { model.renameNotebook(nb.id, to: $0) }
        }
        .sheet(item: $sharing) { nb in NotebookSharesView(notebook: nb) }
        .sheet(isPresented: $showNewNotebook) {
            NameSheet(title: "New Notebook", actionTitle: "Create") { model.newNotebook(named: $0) }
        }
        .confirmationDialog(
            "Delete “\(deleting?.name ?? "")”?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete Notebook", role: .destructive) {
                if let nb = deleting { model.deleteNotebook(nb.id) }
            }
        } message: {
            Text("Its trashed notes are deleted with it. This can't be undone.")
        }
    }

    @ViewBuilder private var content: some View {
        Section("Library") {
            row(.allNotes, "All Notes", "note.text", counts.all)
            if counts.shared > 0 || notebooks.contains(where: \.isShared) {
                row(.sharedWithMe, "Shared with Me", "person.2", counts.shared)
            }
            row(.trash, "Trash", "trash", counts.trash)
        }
        Section("Notebooks") {
            ForEach(notebooks) { nb in
                row(.notebook(nb.id), nb.name, nb.isShared ? "book.closed.circle" : "book.closed", nb.noteCount)
                    .contextMenu { notebookMenu(nb) }
            }
        }
        if !tags.isEmpty {
            Section("Tags") {
                ForEach(tags) { tag in row(.tag(tag.name), tag.name, "tag", tag.count) }
            }
        }
    }

    private func row(_ item: SidebarItem, _ title: String, _ icon: String, _ count: Int) -> some View {
        NavigationLink(value: item) {
            Label(title, systemImage: icon)
                .badge(count)
        }
    }

    @ViewBuilder private func notebookMenu(_ nb: LocalNotebook) -> some View {
        if nb.role.canWrite {
            Button("New Note") { model.newNote(in: nb.id) }
        }
        if nb.role == .owner {
            Button("Rename…") { renaming = nb }
            Button("Share…") { sharing = nb }
                .disabled(nb.pendingCreate)
            Divider()
            Button("Delete…", role: .destructive) { deleting = nb }
                .disabled(nb.noteCount > 0)
        } else {
            Text("Shared with you (\(nb.role == .read ? "read only" : "can edit"))")
        }
    }

    private func reload() {
        notebooks = model.store.notebooks()
        tags = model.store.tags()
        counts = (model.store.count(.all), model.store.count(.sharedWithMe), model.store.count(.trash))
    }
}

struct SyncStatusView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let s = model.status
        Button {
            Task { await model.syncNow() }
        } label: {
            HStack(spacing: 6) {
                switch s.phase {
                case .syncing:
                    ProgressView().controlSize(.small)
                    Text("Syncing…")
                case .offline:
                    Image(systemName: "icloud.slash")
                    Text(s.pendingCount > 0 ? "Offline — \(s.pendingCount) pending" : "Offline")
                case .signedOut:
                    Image(systemName: "person.crop.circle.badge.exclamationmark")
                    Text("Signed out — sign in to sync")
                case .error(let message):
                    Image(systemName: "exclamationmark.icloud")
                    Text(s.pendingCount > 0 ? "Sync failed — \(s.pendingCount) pending" : "Sync failed")
                        .help(message)
                case .idle:
                    if s.pendingCount > 0 {
                        Image(systemName: "arrow.triangle.2.circlepath.icloud")
                        Text("\(s.pendingCount) pending")
                    } else {
                        Image(systemName: "checkmark.icloud")
                        Text("Synced")
                    }
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Sync status")
        .help("Sync now")
    }
}
