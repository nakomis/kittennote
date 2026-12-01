import Foundation

/// The canonical note body: a TipTap/ProseMirror JSON document. Mirrors `packages/core/src/doc.ts`.
///
/// `type` is a plain string rather than an enum so a node type this build doesn't know about still
/// round-trips; likewise any unrecognised top-level keys land in `extra` and are written back out.
/// The Apple apps never edit docs structurally (the embedded TipTap editor does that), so the only
/// thing that matters here is that nothing is lost on the way through.
public struct DocNode: Codable, Sendable, Hashable {
    public var type: String
    public var attrs: [String: JSONValue]?
    public var content: [DocNode]?
    public var marks: [Mark]?
    public var text: String?
    /// Keys this model doesn't know about, preserved verbatim.
    public var extra: [String: JSONValue]

    public init(
        type: String, attrs: [String: JSONValue]? = nil, content: [DocNode]? = nil,
        marks: [Mark]? = nil, text: String? = nil, extra: [String: JSONValue] = [:]
    ) {
        self.type = type
        self.attrs = attrs
        self.content = content
        self.marks = marks
        self.text = text
        self.extra = extra
    }

    private static let known: Set<String> = ["type", "attrs", "content", "marks", "text"]

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyCodingKey.self)
        type = try c.decode(String.self, forKey: AnyCodingKey("type"))
        attrs = try c.decodeIfPresent([String: JSONValue].self, forKey: AnyCodingKey("attrs"))
        content = try c.decodeIfPresent([DocNode].self, forKey: AnyCodingKey("content"))
        marks = try c.decodeIfPresent([Mark].self, forKey: AnyCodingKey("marks"))
        text = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("text"))
        var extra: [String: JSONValue] = [:]
        for key in c.allKeys where !Self.known.contains(key.stringValue) {
            extra[key.stringValue] = try c.decode(JSONValue.self, forKey: key)
        }
        self.extra = extra
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: AnyCodingKey.self)
        try c.encode(type, forKey: AnyCodingKey("type"))
        try c.encodeIfPresent(attrs, forKey: AnyCodingKey("attrs"))
        try c.encodeIfPresent(content, forKey: AnyCodingKey("content"))
        try c.encodeIfPresent(marks, forKey: AnyCodingKey("marks"))
        try c.encodeIfPresent(text, forKey: AnyCodingKey("text"))
        for (key, value) in extra { try c.encode(value, forKey: AnyCodingKey(key)) }
    }
}

public struct Mark: Codable, Sendable, Hashable {
    public var type: String
    public var attrs: [String: JSONValue]?
    public var extra: [String: JSONValue]

    public init(type: String, attrs: [String: JSONValue]? = nil, extra: [String: JSONValue] = [:]) {
        self.type = type
        self.attrs = attrs
        self.extra = extra
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: AnyCodingKey.self)
        type = try c.decode(String.self, forKey: AnyCodingKey("type"))
        attrs = try c.decodeIfPresent([String: JSONValue].self, forKey: AnyCodingKey("attrs"))
        var extra: [String: JSONValue] = [:]
        for key in c.allKeys where key.stringValue != "type" && key.stringValue != "attrs" {
            extra[key.stringValue] = try c.decode(JSONValue.self, forKey: key)
        }
        self.extra = extra
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: AnyCodingKey.self)
        try c.encode(type, forKey: AnyCodingKey("type"))
        try c.encodeIfPresent(attrs, forKey: AnyCodingKey("attrs"))
        for (key, value) in extra { try c.encode(value, forKey: AnyCodingKey(key)) }
    }
}

/// A whole document: a `DocNode` whose type is `doc`.
public typealias Doc = DocNode

public enum DocModel {
    public static let attachmentScheme = "kn-attachment:"

    public static func emptyDoc() -> Doc {
        Doc(type: "doc", content: [DocNode(type: "paragraph")])
    }

    public static func text(_ value: String, marks: [Mark]? = nil) -> DocNode {
        DocNode(type: "text", marks: (marks?.isEmpty ?? true) ? nil : marks, text: value)
    }

    public static func paragraph(_ content: DocNode...) -> DocNode {
        paragraph(content)
    }

    public static func paragraph(_ content: [DocNode]) -> DocNode {
        content.isEmpty ? DocNode(type: "paragraph") : DocNode(type: "paragraph", content: content)
    }

    /// A doc from plain text: one paragraph per line.
    public static func docFromPlainText(_ value: String) -> Doc {
        let normalised = value.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let lines = normalised.components(separatedBy: "\n")
        return Doc(type: "doc", content: lines.map { $0.isEmpty ? paragraph() : paragraph(text($0)) })
    }

    /// A paragraph holding a single link.
    public static func linkParagraph(_ href: String, label: String? = nil) -> DocNode {
        paragraph(text(label ?? href, marks: [Mark(type: "link", attrs: ["href": .string(href)])]))
    }

    /// An image node pointing at a confirmed (or about-to-be-confirmed) attachment.
    public static func image(_ attachment: Attachment) -> DocNode {
        var attrs: [String: JSONValue] = ["src": .string(attachmentScheme + attachment.id)]
        if let f = attachment.filename { attrs["alt"] = .string(f) }
        if let w = attachment.width { attrs["width"] = .number(Double(w)) }
        if let h = attachment.height { attrs["height"] = .number(Double(h)) }
        return DocNode(type: "image", attrs: attrs)
    }

    /// A non-image attachment (PDF etc.).
    public static func fileAttachment(_ attachment: Attachment) -> DocNode {
        var attrs: [String: JSONValue] = [
            "href": .string(attachmentScheme + attachment.id),
            "mime": .string(attachment.mime),
            "size": .number(Double(attachment.size)),
        ]
        if let f = attachment.filename { attrs["filename"] = .string(f) }
        return DocNode(type: "fileAttachment", attrs: attrs)
    }

    private static let blockTypes: Set<String> = [
        "paragraph", "heading", "listItem", "taskItem", "blockquote", "codeBlock", "tableRow", "horizontalRule",
    ]

    /// Flattens a doc to plain text for search and snippets — a straight port of `plainTextOf`.
    public static func plainText(of doc: DocNode) -> String {
        var out = ""
        func walk(_ node: DocNode) {
            switch node.type {
            case "text":
                out += node.text ?? ""
                return
            case "hardBreak":
                out += "\n"
                return
            case "image", "fileAttachment":
                let name = node.attrs?["filename"]?.stringValue ?? node.attrs?["alt"]?.stringValue
                    ?? node.attrs?["title"]?.stringValue
                if let name, !name.isEmpty { out += name }
                return
            case "tableCell", "tableHeader":
                for child in node.content ?? [] { walk(child) }
                out += "\t"
                return
            default:
                break
            }
            if node.type == "taskItem" { out += (node.attrs?["checked"]?.isTruthy ?? false) ? "[x] " : "[ ] " }
            for child in node.content ?? [] { walk(child) }
            if blockTypes.contains(node.type) { out += "\n" }
        }
        walk(doc)
        return out
            .replacing(/[ \t]+\n/, with: "\n")
            .replacing(/\n{3,}/, with: "\n\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A ~200 character single-line excerpt — port of `snippetOf`.
    public static func snippet(of plain: String, length: Int = 200) -> String {
        let flat = plain.replacing(/\s+/, with: " ").trimmingCharacters(in: .whitespaces)
        if flat.count <= length { return flat }
        let cut = String(flat.prefix(length - 1))
        return cut.replacing(/\s+$/, with: "") + "…"
    }

    /// Every attachment id a doc references, in document order, without duplicates.
    public static func attachmentIds(of doc: DocNode) -> [String] {
        var ids: [String] = []
        func walk(_ node: DocNode) {
            if node.type == "image" || node.type == "fileAttachment",
                let src = node.attrs?["src"]?.stringValue ?? node.attrs?["href"]?.stringValue,
                src.hasPrefix(attachmentScheme)
            {
                let id = String(src.dropFirst(attachmentScheme.count))
                if !ids.contains(id) { ids.append(id) }
            }
            for child in node.content ?? [] { walk(child) }
        }
        walk(doc)
        return ids
    }

    /// The doc with every image/file node removed whose attachment isn't in `allowed`. Used when a
    /// note is created before its attachments are confirmed: the API must never see a reference to
    /// an unconfirmed attachment, so those nodes follow in a later update.
    public static func removingAttachments(from doc: Doc, notIn allowed: Set<String>) -> Doc {
        func filter(_ node: DocNode) -> DocNode? {
            if node.type == "image" || node.type == "fileAttachment",
                let src = node.attrs?["src"]?.stringValue ?? node.attrs?["href"]?.stringValue,
                src.hasPrefix(attachmentScheme),
                !allowed.contains(String(src.dropFirst(attachmentScheme.count)))
            {
                return nil
            }
            var copy = node
            if let content = node.content { copy.content = content.compactMap(filter) }
            return copy
        }
        var result = filter(doc) ?? emptyDoc()
        if result.content?.isEmpty ?? true { result.content = [paragraph()] }
        return result
    }
}
