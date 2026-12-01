import KittenNoteShared
import SwiftUI

/// Notes for a sidebar item, newest first, with `.searchable` backed by the local FTS5 index.
struct NoteListView: View {
    @Environment(AppModel.self) private var model
    let item: SidebarItem
    @Binding var selectedNoteId: String?
    /// iPhone pushes the note; the split view selects it.
    let pushes: Bool

    @State private var notes: [NoteListItem] = []
    @State private var query = ""
    @State private var searchPresented = false
    @State private var notebookNames: [String: String] = [:]

    private struct LoadKey: Hashable {
        let item: SidebarItem
        let query: String
        let version: Int
    }

    var body: some View {
        Group {
            if notes.isEmpty {
                emptyState
            } else if pushes {
                List(notes) { note in
                    NavigationLink(value: NoteRoute(id: note.id)) { NoteRow(note: note, notebookName: notebookName(note)) }
                        .contextMenu { NoteMenu(noteId: note.id, trashed: note.trashedAt != nil) }
                        .swipeActions { swipe(note) }
                }
            } else {
                List(notes, selection: $selectedNoteId) { note in
                    NoteRow(note: note, notebookName: notebookName(note))
                        .tag(note.id)
                        .contextMenu { NoteMenu(noteId: note.id, trashed: note.trashedAt != nil) }
                        .swipeActions { swipe(note) }
                }
            }
        }
        .navigationTitle(title)
        #if os(macOS)
            .navigationSplitViewColumnWidth(min: 260, ideal: 320)
        #endif
        .searchable(text: $query, isPresented: $searchPresented, prompt: "Search notes")
        .onChange(of: model.searchFocusRequest) { searchPresented = true }
        .toolbar {
            if canCreate {
                ToolbarItem(placement: .primaryAction) {
                    Button { newNote() } label: { Label("New Note", systemImage: "square.and.pencil") }
                }
            }
        }
        .task(id: LoadKey(item: item, query: query, version: model.dataVersion)) { reload() }
    }

    @ViewBuilder private var emptyState: some View {
        if !query.isEmpty {
            ContentUnavailableView.search(text: query)
        } else if item == .trash {
            ContentUnavailableView("Trash is empty", systemImage: "trash")
        } else {
            ContentUnavailableView {
                Label("No notes yet", systemImage: "note.text")
            } description: {
                Text(canCreate ? "Notes you write here sync to all your devices." : "Nothing here yet.")
            } actions: {
                if canCreate { Button("New Note") { newNote() } }
            }
        }
    }

    @ViewBuilder private func swipe(_ note: NoteListItem) -> some View {
        if note.trashedAt != nil {
            Button("Restore") { model.restore(note.id) }.tint(.green)
        } else if model.role(ofNotebook: note.notebookId)?.canWrite ?? false {
            Button("Trash", role: .destructive) { model.trash(note.id) }
        }
    }

    private var title: String {
        switch item {
        case .allNotes: "All Notes"
        case .notebook(let id): model.store.notebook(id: id)?.name ?? "Notebook"
        case .sharedWithMe: "Shared with Me"
        case .tag(let t): "#\(t)"
        case .trash: "Trash"
        }
    }

    private var canCreate: Bool {
        switch item {
        case .trash, .sharedWithMe: false
        case .notebook(let id): model.role(ofNotebook: id)?.canWrite ?? false
        default: true
        }
    }

    private func newNote() {
        var tags: [String] = []
        var notebookId: String?
        if case .tag(let t) = item { tags = [t] }
        if case .notebook(let id) = item { notebookId = id }
        model.newNote(in: notebookId, tags: tags)
    }

    private func notebookName(_ note: NoteListItem) -> String? {
        if case .notebook = item { return nil }
        return notebookNames[note.notebookId]
    }

    private func reload() {
        let filter = item.filter
        notes = query.isEmpty ? model.store.notes(filter) : model.store.search(query, in: filter)
        notebookNames = Dictionary(model.store.notebooks().map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
    }
}

struct NoteRow: View {
    @Environment(AppModel.self) private var model
    let note: NoteListItem
    let notebookName: String?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(note.title.isEmpty ? "Untitled" : note.title)
                    .font(.headline)
                    .lineLimit(1)
                    .foregroundStyle(note.title.isEmpty ? .secondary : .primary)
                if let highlight = note.highlight, !highlight.isEmpty {
                    Text(Self.highlighted(highlight)).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                } else if !note.snippet.isEmpty {
                    Text(note.snippet).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
                HStack(spacing: 6) {
                    Text(Self.date(note.updatedAt))
                    if let notebookName { Text("· \(notebookName)") }
                    if note.dirty { Image(systemName: "arrow.triangle.2.circlepath").accessibilityLabel("Not yet synced") }
                }
                .font(.caption)
                .foregroundStyle(.tertiary)
            }
            Spacer(minLength: 0)
            if let thumb = note.thumbnailId {
                AttachmentThumbnail(sha256: thumb, noteId: note.id)
                    .frame(width: 54, height: 54)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            }
        }
        .padding(.vertical, 3)
    }

    /// «match» → bold.
    static func highlighted(_ text: String) -> AttributedString {
        var result = AttributedString()
        var bold = false
        var current = ""
        func flush() {
            var part = AttributedString(current)
            if bold { part.inlinePresentationIntent = .stronglyEmphasized }
            result += part
            current = ""
        }
        for ch in text {
            if ch == "«" { flush(); bold = true } else if ch == "»" { flush(); bold = false } else { current.append(ch) }
        }
        flush()
        return result
    }

    static func date(_ iso: String) -> String {
        guard let d = ISODate.parse(iso) else { return "" }
        if Calendar.current.isDateInToday(d) { return d.formatted(date: .omitted, time: .shortened) }
        return d.formatted(date: .abbreviated, time: .omitted)
    }
}

/// A list thumbnail from the attachment cache (downloaded on demand).
struct AttachmentThumbnail: View {
    @Environment(AppModel.self) private var model
    let sha256: String
    let noteId: String
    @State private var image: Image?

    var body: some View {
        ZStack {
            Rectangle().fill(.quaternary)
            if let image { image.resizable().scaledToFill() }
        }
        .task(id: sha256) {
            guard let url = try? await model.attachments.localURL(sha256, noteId: noteId),
                let data = try? Data(contentsOf: url)
            else { return }
            #if os(iOS)
                if let ui = UIImage(data: data)?.preparingThumbnail(of: CGSize(width: 120, height: 120)) {
                    image = Image(uiImage: ui)
                }
            #else
                if let ns = NSImage(data: data) { image = Image(nsImage: ns) }
            #endif
        }
    }
}

/// Context-menu actions for a note.
struct NoteMenu: View {
    @Environment(AppModel.self) private var model
    let noteId: String
    let trashed: Bool

    var body: some View {
        let note = model.store.note(id: noteId)
        let writable = note.flatMap { model.role(ofNotebook: $0.notebookId) }?.canWrite ?? false
        if trashed {
            Button("Restore") { model.restore(noteId) }.disabled(!writable)
            Button("Delete Forever", role: .destructive) { model.purge(noteId) }.disabled(!writable)
        } else if writable {
            MoveMenu(noteId: noteId)
            Divider()
            Button("Move to Trash", role: .destructive) { model.trash(noteId) }
        }
    }
}

struct MoveMenu: View {
    @Environment(AppModel.self) private var model
    let noteId: String

    var body: some View {
        let current = model.store.note(id: noteId)?.notebookId
        Menu("Move to") {
            ForEach(model.store.notebooks().filter { $0.role.canWrite && $0.id != current }) { nb in
                Button(nb.name) { model.move(noteId, to: nb.id) }
            }
        }
    }
}
