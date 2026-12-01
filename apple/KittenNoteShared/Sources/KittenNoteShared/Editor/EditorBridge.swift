import Foundation
import UniformTypeIdentifiers
import WebKit

/// Messages from the embedded editor (JS → Swift, handler `kittennote`).
public enum EditorEvent: Sendable, Equatable {
    case ready
    case change(doc: Doc, plainText: String)
    case requestAttachment(id: String)
    case pickAttachment
    case openLink(URL)
    case height(Double)

    /// Parses a `postMessage` body. Returns nil for anything malformed or unknown.
    public static func parse(_ body: Any) -> EditorEvent? {
        guard let dict = body as? [String: Any], let type = dict["type"] as? String else { return nil }
        switch type {
        case "ready":
            return .ready
        case "change":
            guard let raw = dict["doc"], JSONSerialization.isValidJSONObject(raw),
                let data = try? JSONSerialization.data(withJSONObject: raw),
                let doc = try? JSONDecoder().decode(Doc.self, from: data)
            else { return nil }
            let plain = dict["plainText"] as? String ?? DocModel.plainText(of: doc)
            return .change(doc: doc, plainText: plain)
        case "requestAttachment":
            guard let id = dict["id"] as? String, ULID.isSha256(id) else { return nil }
            return .requestAttachment(id: id)
        case "pickAttachment":
            return .pickAttachment
        case "openLink":
            guard let href = dict["href"] as? String, let url = URL(string: href) else { return nil }
            return .openLink(url)
        case "height":
            guard let value = (dict["value"] as? NSNumber)?.doubleValue else { return nil }
            return .height(value)
        default:
            return nil
        }
    }
}

/// Where the editor's files come from: the web team's bundle if the build copied it in, else the
/// committed read-only placeholder.
public enum EditorBundle {
    public static var resourcesDirectory: URL? { Bundle.module.url(forResource: "Resources", withExtension: nil) }

    /// (directory to serve, entry file name).
    public static func locate() -> (directory: URL, entry: String, isPlaceholder: Bool)? {
        guard let resources = resourcesDirectory else { return nil }
        let editor = resources.appending(path: "editor", directoryHint: .isDirectory)
        for entry in ["editor-embed.html", "index.html"]
        where FileManager.default.fileExists(atPath: editor.appending(path: entry).path) {
            return (editor, entry, false)
        }
        let placeholder = resources.appending(path: "placeholder", directoryHint: .isDirectory)
        return (placeholder, "editor.html", true)
    }
}

/// Hosts the TipTap editor in a `WKWebView` and speaks the bridge:
///
/// - JS → Swift on `window.webkit.messageHandlers.kittennote`: `ready`, `change {doc, plainText}`,
///   `requestAttachment {id}`, `pickAttachment`, `openLink {href}`, `height {value}`.
/// - Swift → JS on `window.kittennote`: `setDoc(doc, {readOnly})`, `setAttachmentUrl(id, url)`,
///   `insertAttachment({id, mime, filename, width, height})`, `focus()`, `exec(command)`.
///
/// The editor is served from a `kn-editor://` scheme (Vite emits ES modules, which WebKit won't load
/// from `file://`), and attachments from `kn-attachment:<sha256>` — the same URL the doc stores — via
/// a scheme handler reading the local cache, so images work offline.
@MainActor
public final class EditorController: NSObject {
    public let webView: WKWebView
    public var onEvent: ((EditorEvent) -> Void)?
    public private(set) var isReady = false
    public private(set) var isPlaceholder = false
    private var queued: [(String, [String: Any])] = []

    /// `attachments` returns the bytes and MIME type for a sha256 (cache, else download).
    public init(attachments: @escaping @Sendable (String) async throws -> (Data, String)) {
        let config = WKWebViewConfiguration()
        let located = EditorBundle.locate()
        config.setURLSchemeHandler(DirectorySchemeHandler(directory: located?.directory), forURLScheme: "kn-editor")
        config.setURLSchemeHandler(AttachmentSchemeHandler(provider: attachments), forURLScheme: "kn-attachment")
        let controller = WKUserContentController()
        config.userContentController = controller
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        controller.add(WeakMessageHandler(self), name: "kittennote")
        webView.navigationDelegate = self
        #if os(iOS)
            webView.isOpaque = false
            webView.backgroundColor = .clear
            webView.scrollView.keyboardDismissMode = .interactive
        #else
            webView.setValue(false, forKey: "drawsBackground")
        #endif
        if let located {
            isPlaceholder = located.isPlaceholder
            webView.load(URLRequest(url: URL(string: "kn-editor://app/\(located.entry)")!))
        }
    }

    deinit {
        MainActor.assumeIsolated {
            webView.configuration.userContentController.removeScriptMessageHandler(forName: "kittennote")
        }
    }

    fileprivate func receive(_ body: Any) {
        guard let event = EditorEvent.parse(body) else { return }
        if case .ready = event {
            isReady = true
            let pending = queued
            queued.removeAll()
            for (js, args) in pending { call(js, args) }
        }
        onEvent?(event)
    }

    private func call(_ js: String, _ args: [String: Any] = [:]) {
        guard isReady else {
            queued.append((js, args))
            return
        }
        webView.callAsyncJavaScript(js, arguments: args, in: nil, in: .page) { _ in }
    }

    private static func foundationObject<T: Encodable>(_ value: T) -> Any {
        guard let data = try? JSONEncoder().encode(value),
            let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        else { return NSNull() }
        return obj
    }

    // MARK: - Swift → JS

    public func setDoc(_ doc: Doc, readOnly: Bool) {
        // A new doc replaces anything not yet delivered.
        queued.removeAll { $0.0.contains("setDoc") }
        call("window.kittennote.setDoc(doc, { readOnly: readOnly })", ["doc": Self.foundationObject(doc), "readOnly": readOnly])
    }

    public func setAttachmentUrl(id: String, url: String) {
        call("window.kittennote.setAttachmentUrl(id, url)", ["id": id, "url": url])
    }

    public func insertAttachment(_ a: Attachment) {
        var obj: [String: Any] = ["id": a.id, "mime": a.mime]
        if let f = a.filename { obj["filename"] = f }
        if let w = a.width { obj["width"] = w }
        if let h = a.height { obj["height"] = h }
        call("window.kittennote.insertAttachment(attachment)", ["attachment": obj])
    }

    public func focus() { call("window.kittennote.focus()") }

    public func exec(_ command: String) { call("window.kittennote.exec(command)", ["command": command]) }
}

extension EditorController: WKNavigationDelegate {
    /// Only the editor itself loads in the web view; any other navigation opens externally.
    public func webView(
        _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if url.scheme == "kn-editor" || url.scheme == "about" {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            onEvent?(.openLink(url))
        }
    }
}

/// Breaks the retain cycle WKUserContentController would otherwise make with its handler.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: EditorController?
    init(_ target: EditorController) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        MainActor.assumeIsolated { target?.receive(message.body) }
    }
}

/// Serves files from a directory under `kn-editor://app/…`.
@MainActor
final class DirectorySchemeHandler: NSObject, WKURLSchemeHandler {
    let directory: URL?
    init(directory: URL?) { self.directory = directory }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let directory, let url = task.request.url else { return task.didFailWithError(URLError(.badURL)) }
        let relative = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let file = directory.appending(path: relative).standardizedFileURL
        // Never serve anything outside the editor directory.
        guard file.path.hasPrefix(directory.standardizedFileURL.path), let data = try? Data(contentsOf: file) else {
            return task.didFailWithError(URLError(.fileDoesNotExist))
        }
        let mime = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        task.didReceive(
            HTTPURLResponse(
                url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": mime, "Content-Length": "\(data.count)", "Cache-Control": "no-cache"])!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

/// Serves `kn-attachment:<sha256>` from the local cache, downloading when missing.
@MainActor
final class AttachmentSchemeHandler: NSObject, WKURLSchemeHandler {
    let provider: @Sendable (String) async throws -> (Data, String)
    private var stopped = Set<ObjectIdentifier>()

    init(provider: @escaping @Sendable (String) async throws -> (Data, String)) { self.provider = provider }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url else { return task.didFailWithError(URLError(.badURL)) }
        let raw = url.absoluteString
        let sha = String(raw.dropFirst(DocModel.attachmentScheme.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard ULID.isSha256(sha) else { return task.didFailWithError(URLError(.badURL)) }
        let key = ObjectIdentifier(task)
        let provider = provider
        nonisolated(unsafe) let task = task
        Task { @MainActor in
            do {
                let (data, mime) = try await provider(sha)
                guard !self.stopped.contains(key) else { return }
                task.didReceive(
                    HTTPURLResponse(
                        url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                        headerFields: ["Content-Type": mime, "Content-Length": "\(data.count)"])!)
                task.didReceive(data)
                task.didFinish()
            } catch {
                guard !self.stopped.contains(key) else { return }
                task.didFailWithError(error)
            }
            self.stopped.remove(key)
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        stopped.insert(ObjectIdentifier(task))
    }
}
