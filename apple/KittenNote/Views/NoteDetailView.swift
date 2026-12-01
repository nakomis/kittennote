import KittenNoteShared
import SwiftUI
import UniformTypeIdentifiers

/// One note: title, tags and the embedded TipTap editor. Every change writes the local store at once
/// (and queues an update); sync pushes it shortly after.
struct NoteDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let noteId: String

    @State private var note: LocalNote?
    @State private var title = ""
    @State private var editor: EditorController?
    /// The version last handed to the editor, so remote updates reload it but our own edits don't.
    @State private var loadedVersion: Int?
    @State private var loadedReadOnly: Bool?
    @State private var showImporter = false
    @State private var showInfo = false

    private var role: Role { note.flatMap { model.role(ofNotebook: $0.notebookId) } ?? .read }
    private var readOnly: Bool { !role.canWrite || note?.isTrashed == true }

    var body: some View {
        Group {
            if let note {
                VStack(spacing: 0) {
                    banner(note)
                    header(note)
                    Divider()
                    if let editor {
                        EditorWebView(controller: editor)
                    } else {
                        Spacer()
                    }
                }
            } else {
                ContentUnavailableView("Note not found", systemImage: "questionmark.folder",
                                       description: Text("It may have been deleted or moved somewhere you can't see."))
            }
        }
        .toolbar { toolbar }
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .fileImporter(isPresented: $showImporter, allowedContentTypes: [.image, .pdf, .item], allowsMultipleSelection: true) {
            result in
            guard case .success(let urls) = result else { return }
            for attachment in model.attach(urls, to: noteId) { editor?.insertAttachment(attachment) }
        }
        .sheet(isPresented: $showInfo) { if let note { NoteInfoView(note: note) } }
        .task(id: model.dataVersion) { reload() }
        .onAppear(perform: makeEditor)
    }

    // MARK: - Pieces

    @ViewBuilder private func banner(_ note: LocalNote) -> some View {
        if note.isTrashed {
            HStack {
                Label("This note is in the Trash.", systemImage: "trash")
                Spacer()
                if role.canWrite { Button("Restore") { model.restore(noteId) } }
            }
            .font(.callout)
            .padding(10)
            .background(.yellow.opacity(0.15))
        } else if !role.canWrite {
            Label("Shared with you read-only.", systemImage: "lock")
                .font(.callout)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(.secondary.opacity(0.1))
        }
    }

    @ViewBuilder private func header(_ note: LocalNote) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("Title", text: $title, axis: .vertical)
                .font(.title2.bold())
                .textFieldStyle(.plain)
                .disabled(readOnly)
                .onChange(of: title) { _, new in
                    if new != note.title { model.saveTitle(noteId, new) }
                }
                .onSubmit { editor?.focus() }
            TagEditor(tags: note.tags, readOnly: readOnly) { model.saveTags(noteId, $0) }
            if let source = note.sourceUrl, let url = URL(string: source) {
                Link(destination: url) {
                    Label(url.host() ?? source, systemImage: "link").font(.caption).lineLimit(1)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if note != nil {
            ToolbarItemGroup(placement: .primaryAction) {
                if !readOnly {
                    Button { showImporter = true } label: { Label("Attach", systemImage: "paperclip") }
                }
                Menu {
                    if let note, !note.isTrashed, role.canWrite { MoveMenu(noteId: noteId) }
                    Button { showInfo = true } label: { Label("Info", systemImage: "info.circle") }
                    Divider()
                    if let note {
                        NoteMenu(noteId: noteId, trashed: note.isTrashed)
                    }
                } label: {
                    Label("More", systemImage: "ellipsis.circle")
                }
            }
        }
    }

    // MARK: - Editor plumbing

    private func makeEditor() {
        guard editor == nil else { return }
        let service = model.attachments
        let controller = EditorController { sha in
            let url = try await service.localURL(sha)
            let data = try Data(contentsOf: url)
            return (data, await service.mimeType(sha))
        }
        controller.onEvent = { event in handle(event) }
        editor = controller
        reload()
    }

    private func handle(_ event: EditorEvent) {
        switch event {
        case .ready:
            loadedVersion = nil
            reload()
        case .change(let doc, let plainText):
            guard !readOnly, doc != note?.doc else { return }
            model.saveDoc(noteId, doc, plainText: plainText)
        case .requestAttachment(let id):
            // The scheme handler serves kn-attachment: URLs from the cache (downloading if needed).
            editor?.setAttachmentUrl(id: id, url: DocModel.attachmentScheme + id)
        case .pickAttachment:
            if !readOnly { showImporter = true }
        case .openLink(let url):
            openURL(url)
        case .height:
            break  // The web view scrolls itself.
        }
    }

    private func reload() {
        guard let fresh = model.store.note(id: noteId) else {
            note = nil
            return
        }
        let first = note == nil
        note = fresh
        if first || (fresh.title != title && !fresh.dirty) { title = fresh.title }
        // Hand the doc to the editor on first load, and again only when the server brought a new
        // version and we have nothing unsent (never while the user's own edits are in flight).
        if let editor, editor.isReady,
            loadedVersion == nil || readOnly != loadedReadOnly || (fresh.version != loadedVersion && !fresh.dirty)
        {
            editor.setDoc(fresh.doc, readOnly: readOnly)
            loadedVersion = fresh.version
            loadedReadOnly = readOnly
        }
    }
}

/// Chips for each tag, plus a field to add one.
struct TagEditor: View {
    let tags: [String]
    let readOnly: Bool
    let onChange: ([String]) -> Void
    @State private var draft = ""

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Image(systemName: "tag").foregroundStyle(.secondary).font(.caption)
                ForEach(tags, id: \.self) { tag in
                    HStack(spacing: 4) {
                        Text(tag)
                        if !readOnly {
                            Button {
                                onChange(tags.filter { $0 != tag })
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Remove tag \(tag)")
                        }
                    }
                    .font(.caption)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(.tint.opacity(0.15)))
                }
                if !readOnly {
                    TextField("Add tag", text: $draft)
                        .textFieldStyle(.plain)
                        .font(.caption)
                        .frame(minWidth: 80)
                        #if os(iOS)
                            .textInputAutocapitalization(.never)
                        #endif
                        .onSubmit(add)
                }
            }
        }
    }

    private func add() {
        let new = draft.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        draft = ""
        guard !new.isEmpty else { return }
        onChange(tags + new.filter { n in !tags.contains { $0.caseInsensitiveCompare(n) == .orderedSame } })
    }
}

struct NoteInfoView: View {
    let note: LocalNote
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                LabeledContent("Created", value: NoteRow.date(note.createdAt))
                LabeledContent("Updated", value: NoteRow.date(note.updatedAt))
                LabeledContent("Version", value: "\(note.version)")
                LabeledContent("Sync", value: note.dirty ? "Changes waiting to sync" : "Up to date")
                LabeledContent("Attachments", value: "\(note.attachments.count)")
                LabeledContent("Words", value: "\(note.plainText.split(whereSeparator: \.isWhitespace).count)")
            }
            .formStyle(.grouped)
            .navigationTitle("Note Info")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        #if os(macOS)
            .frame(minWidth: 340, minHeight: 300)
        #endif
    }
}

#if os(iOS)
    struct EditorWebView: UIViewRepresentable {
        let controller: EditorController
        func makeUIView(context: Context) -> WKWebViewHost { WKWebViewHost(controller.webView) }
        func updateUIView(_ view: WKWebViewHost, context: Context) {}
    }

    /// Wraps the controller's web view so SwiftUI can own a fresh container view.
    final class WKWebViewHost: UIView {
        init(_ child: UIView) {
            super.init(frame: .zero)
            child.translatesAutoresizingMaskIntoConstraints = false
            addSubview(child)
            NSLayoutConstraint.activate([
                child.topAnchor.constraint(equalTo: topAnchor), child.bottomAnchor.constraint(equalTo: bottomAnchor),
                child.leadingAnchor.constraint(equalTo: leadingAnchor), child.trailingAnchor.constraint(equalTo: trailingAnchor),
            ])
        }
        required init?(coder: NSCoder) { fatalError() }
    }
#else
    struct EditorWebView: NSViewRepresentable {
        let controller: EditorController
        func makeNSView(context: Context) -> NSView {
            let host = NSView()
            let child = controller.webView
            child.translatesAutoresizingMaskIntoConstraints = false
            host.addSubview(child)
            NSLayoutConstraint.activate([
                child.topAnchor.constraint(equalTo: host.topAnchor), child.bottomAnchor.constraint(equalTo: host.bottomAnchor),
                child.leadingAnchor.constraint(equalTo: host.leadingAnchor), child.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            ])
            return host
        }
        func updateNSView(_ view: NSView, context: Context) {}
    }
#endif
