import KittenNoteShared
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Share extension entry point: hosts the SwiftUI compose view.
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let model = ShareModel(items: extensionContext?.inputItems as? [NSExtensionItem] ?? [])
        let root = ShareComposeView(model: model) { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
        } onCancel: { [weak self] in
            self?.extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
        }
        let hosting = UIHostingController(rootView: root)
        addChild(hosting)
        hosting.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(hosting.view)
        NSLayoutConstraint.activate([
            hosting.view.topAnchor.constraint(equalTo: view.topAnchor),
            hosting.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            hosting.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            hosting.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        hosting.didMove(toParent: self)
    }
}

/// A file the user is sharing (image or PDF), held in memory until Post.
struct SharedFile: Identifiable, Sendable {
    let id = UUID()
    let data: Data
    let filename: String
    let mime: String
    var isImage: Bool { mime.hasPrefix("image/") }
}

@MainActor
@Observable
final class ShareModel {
    let environment = AppEnvironment.fromBundle()
    var title = ""
    var text = ""
    var tagsText = ""
    var sourceUrl: String?
    var files: [SharedFile] = []
    var notebooks: [LocalNotebook] = []
    var notebookId: String?
    var loading = true
    var posting = false
    var error: String?
    let signedIn: Bool

    private let store: LocalStore?
    private let cache = AttachmentCache()
    private let items: [NSExtensionItem]

    init(items: [NSExtensionItem]) {
        self.items = items
        // The extension *does* post Darwin notifications: they tell the running app to sync.
        store = try? LocalStore(url: SharedContainer.storeURL(environment: environment.name), postsDarwinNotifications: true)
        signedIn = (try? KeychainTokenStore(account: "cognito-\(environment.name)", accessGroup: environment.keychainGroup).load()) != nil
        notebooks = store?.notebooks().filter { $0.role.canWrite } ?? []
        notebookId = notebooks.first(where: { $0.role == .owner })?.id ?? notebooks.first?.id
        Task { await load() }
    }

    var canPost: Bool { !posting && !loading && notebookId != nil && store != nil }

    // MARK: Loading the shared items

    private func load() async {
        defer { loading = false }
        if let first = items.first {
            if let t = first.attributedTitle?.string, !t.isEmpty { title = t }
            if let body = first.attributedContentText?.string, !body.isEmpty { text = body }
        }
        for provider in items.flatMap({ $0.attachments ?? [] }) {
            if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                !provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
                let url = await loadURL(provider), url.scheme?.hasPrefix("http") == true
            {
                sourceUrl = url.absoluteString
                if title.isEmpty { title = url.host() ?? url.absoluteString }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
                let data = await loadData(provider, .image)
            {
                let name = provider.suggestedName.map { $0.contains(".") ? $0 : "\($0).jpg" } ?? "Image.jpg"
                files.append(SharedFile(data: data, filename: name, mime: AttachmentCache.mimeType(for: data, filename: name)))
            } else if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier),
                let data = await loadData(provider, .pdf)
            {
                let name = provider.suggestedName.map { $0.hasSuffix(".pdf") ? $0 : "\($0).pdf" } ?? "Document.pdf"
                files.append(SharedFile(data: data, filename: name, mime: "application/pdf"))
            } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                let s = await loadText(provider)
            {
                if s.hasPrefix("http"), let url = URL(string: s.trimmingCharacters(in: .whitespacesAndNewlines)), sourceUrl == nil {
                    sourceUrl = url.absoluteString
                    if title.isEmpty { title = url.host() ?? s }
                } else if !text.contains(s) {
                    text = text.isEmpty ? s : text + "\n\n" + s
                }
            }
        }
        if title.isEmpty, let first = files.first { title = first.filename }
    }

    private func loadURL(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { cont in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in cont.resume(returning: url) }
        }
    }

    private func loadText(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { cont in
            _ = provider.loadObject(ofClass: String.self) { s, _ in cont.resume(returning: s) }
        }
    }

    private func loadData(_ provider: NSItemProvider, _ type: UTType) async -> Data? {
        await withCheckedContinuation { cont in
            _ = provider.loadDataRepresentation(for: type) { data, _ in cont.resume(returning: data) }
        }
    }

    // MARK: Posting

    /// Writes the note and its attachments into the shared store's outbox (works offline), then
    /// makes a best-effort push. Whatever doesn't make it, the app syncs next time it runs.
    func post() async -> Bool {
        guard let store, let notebookId else { return false }
        posting = true
        defer { posting = false }
        do {
            let tags = tagsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            var content: [DocNode] = []
            if !text.isEmpty { content += DocModel.docFromPlainText(text).content ?? [] }
            if let sourceUrl { content.append(DocModel.linkParagraph(sourceUrl)) }
            let textDoc = Doc(type: "doc", content: content.isEmpty ? [DocModel.paragraph()] : content)

            let note = try store.createNote(
                notebookId: notebookId, title: title.isEmpty ? "Shared note" : title, doc: textDoc, tags: tags,
                sourceUrl: sourceUrl)
            if !files.isEmpty {
                var nodes: [DocNode] = []
                for file in files {
                    let meta = try cache.ingest(file.data, filename: file.filename, mime: file.mime)
                    try store.addAttachment(meta, toNote: note.id)
                    nodes.append(meta.isImage ? DocModel.image(meta) : DocModel.fileAttachment(meta))
                }
                // Queued after the uploads, so the reference only reaches the server once confirmed.
                try store.updateNote(id: note.id, doc: Doc(type: "doc", content: content + nodes))
            }
            await bestEffortPush(store)
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    private func bestEffortPush(_ store: LocalStore) async {
        guard signedIn else { return }
        let auth = AuthSession(config: environment.authConfig, store: KeychainTokenStore(account: "cognito-\(environment.name)", accessGroup: environment.keychainGroup))
        let api = APIClient(baseURL: environment.apiURL) { try await auth.idToken() }
        let engine = SyncEngine(store: store, api: api, cache: cache)
        // Extensions get little time: give the push a few seconds, then leave the rest to the app.
        await withTaskGroup(of: Void.self) { group in
            group.addTask { try? await engine.push() }
            group.addTask { try? await Task.sleep(for: .seconds(8)) }
            await group.next()
            group.cancelAll()
        }
    }
}

struct ShareComposeView: View {
    @Bindable var model: ShareModel
    let onDone: () -> Void
    let onCancel: () -> Void

    var body: some View {
        NavigationStack {
            Form {
                if model.notebooks.isEmpty {
                    Section {
                        Text(model.signedIn
                             ? "Open KittenNote once so your notebooks sync to this device."
                             : "Sign in to KittenNote first, then try sharing again.")
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    TextField("Title", text: $model.title)
                    Picker("Notebook", selection: $model.notebookId) {
                        ForEach(model.notebooks) { nb in Text(nb.name).tag(Optional(nb.id)) }
                    }
                    TextField("Tags (comma-separated)", text: $model.tagsText)
                        .textInputAutocapitalization(.never)
                }
                if let url = model.sourceUrl {
                    Section("Link") { Text(url).font(.footnote).foregroundStyle(.secondary).lineLimit(2) }
                }
                Section("Note") {
                    TextField("Add a note…", text: $model.text, axis: .vertical).lineLimit(4...12)
                }
                if !model.files.isEmpty {
                    Section("Attachments") {
                        ForEach(model.files) { file in
                            HStack {
                                if file.isImage, let img = UIImage(data: file.data)?.preparingThumbnail(of: CGSize(width: 88, height: 88)) {
                                    Image(uiImage: img).resizable().scaledToFill().frame(width: 44, height: 44)
                                        .clipShape(RoundedRectangle(cornerRadius: 6))
                                } else {
                                    Image(systemName: "doc").frame(width: 44, height: 44)
                                }
                                Text(file.filename).lineLimit(1)
                            }
                        }
                    }
                }
                if let error = model.error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .navigationTitle("KittenNote")
            .navigationBarTitleDisplayMode(.inline)
            .overlay { if model.loading { ProgressView() } }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(model.posting ? "Saving…" : "Post") {
                        Task { if await model.post() { onDone() } }
                    }
                    .disabled(!model.canPost)
                }
            }
        }
    }
}
