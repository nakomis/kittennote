import Foundation
import Testing

@testable import KittenNoteShared

private func fixture(_ name: String) throws -> Data {
    let url = try #require(Bundle.module.url(forResource: "Fixtures/\(name)", withExtension: nil))
    return try Data(contentsOf: url)
}

private func jsonObject(_ data: Data) throws -> NSObject {
    try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) as! NSObject
}

@Suite("Models")
struct ModelTests {
    struct ParityCase: Decodable {
        let doc: Doc
        let plainText: String
        let snippet: String
        let attachmentIds: [String]
    }

    struct Parity: Decodable {
        let docFromPlainText: Doc
        let cases: [ParityCase]
    }

    @Test("Doc helpers match packages/core/src/doc.ts output")
    func docParity() throws {
        let parity = try JSONDecoder().decode(Parity.self, from: fixture("doc-parity.json"))
        #expect(parity.cases.count == 3)
        for c in parity.cases {
            #expect(DocModel.plainText(of: c.doc) == c.plainText)
            #expect(DocModel.snippet(of: c.plainText) == c.snippet)
            #expect(DocModel.attachmentIds(of: c.doc) == c.attachmentIds)
        }
        #expect(DocModel.docFromPlainText("Line one\r\nLine two\n\nLine four") == parity.docFromPlainText)
    }

    @Test("Docs round-trip JSON exactly, including unknown nodes, attrs and keys")
    func docRoundTrip() throws {
        let data = try fixture("doc-parity.json")
        let raw = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        for c in raw["cases"] as! [[String: Any]] {
            let original = try JSONSerialization.data(withJSONObject: c["doc"]!)
            let doc = try JSONDecoder().decode(Doc.self, from: original)
            let reencoded = try JSONEncoder().encode(doc)
            #expect(try jsonObject(reencoded) == jsonObject(original))
        }
        let rich = try JSONDecoder().decode(Parity.self, from: data).cases[0].doc
        let future = try #require(rich.content?.last)
        #expect(future.type == "futureNode")
        #expect(future.extra["someNewKey"] == "kept")
        #expect(future.attrs?["anything"] == [1, 2.5, "x", ["nested": true]])
    }

    @Test("Integral numbers stay integral on the wire")
    func integralNumbers() throws {
        let node = DocNode(type: "heading", attrs: ["level": 2, "ratio": 0.5])
        let json = String(decoding: try JSONEncoder().encode(node), as: UTF8.self)
        #expect(json.contains("\"level\":2"))
        #expect(json.contains("\"ratio\":0.5"))
    }

    @Test("A sync response as the TS API produces it decodes and re-encodes losslessly")
    func syncResponseRoundTrip() throws {
        let data = try fixture("sync-response.json")
        let res = try JSONDecoder().decode(SyncResponse.self, from: data)
        #expect(res.hasMore == false)
        #expect(res.notebooks.map(\.role) == [.owner, .read])
        #expect(res.notebooks[0].noteCount == 2)
        let live = res.notes[0]
        #expect(live.attachments.values.first?.width == 640)
        #expect(live.sourceUrl == "https://example.com/recipe")
        #expect(live.tags == ["cats", "food"])
        let tombstone = res.notes[1]
        #expect(tombstone.isTombstone)
        #expect(tombstone.title == "")
        #expect(tombstone.version == 0)

        // Live notes and notebooks survive a round trip unchanged.
        let reencoded = try JSONEncoder().encode(live)
        let original = (try JSONSerialization.jsonObject(with: data) as! [String: Any])["notes"] as! [Any]
        #expect(try jsonObject(reencoded) == (original[0] as! NSObject))
    }

    @Test("UpdateNoteRequest distinguishes absent, null and set sourceUrl")
    func updateTriState() throws {
        func encode(_ r: UpdateNoteRequest) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(r)) as! [String: Any]
        }
        let absent = try encode(UpdateNoteRequest(baseVersion: 3, title: "T"))
        #expect(absent["sourceUrl"] == nil)
        #expect(absent["baseVersion"] as? Int == 3)
        let cleared = try encode(UpdateNoteRequest(baseVersion: 3, sourceUrl: .some(nil)))
        #expect(cleared["sourceUrl"] is NSNull)
        let set = try encode(UpdateNoteRequest(baseVersion: 3, sourceUrl: "https://x.test"))
        #expect(set["sourceUrl"] as? String == "https://x.test")

        let back = try JSONDecoder().decode(UpdateNoteRequest.self, from: Data(#"{"baseVersion":1,"sourceUrl":null}"#.utf8))
        #expect(back.sourceUrl == .some(nil))
    }

    @Test("Roles and API error bodies decode")
    func smallTypes() throws {
        let share = try JSONDecoder().decode(
            Share.self,
            from: Data(#"{"notebookId":"N","userId":"u","email":"mum@example.com","role":"write","createdAt":"2026-01-01T00:00:00.000Z"}"#.utf8))
        #expect(share.role == .write)
        #expect(Role.read.canWrite == false)
        let err = try JSONDecoder().decode(ApiErrorBody.self, from: Data(#"{"error":"not_found","message":"Nope"}"#.utf8))
        #expect(err.error == "not_found")
    }

    @Test("ULIDs are 26 Crockford characters and sort by time")
    func ulid() {
        let a = ULID.newId(now: Date(timeIntervalSince1970: 1_700_000_000))
        let b = ULID.newId(now: Date(timeIntervalSince1970: 1_700_000_001))
        #expect(ULID.isId(a))
        #expect(a.count == 26)
        #expect(a < b)
        // Same timestamp encoding as id.ts: 1700000000000 ms → "01HF7YAT00".
        #expect(a.hasPrefix("01HF7YAT00"))
        #expect(!ULID.isId("01HF7YAT00ILOU0000000000000"))
        #expect(ULID.isSha256(String(repeating: "a", count: 64)))
        #expect(!ULID.isSha256(String(repeating: "A", count: 64)))
    }

    @Test("Attachment nodes for unconfirmed uploads can be stripped")
    func stripAttachments() {
        let a = Attachment(id: String(repeating: "a", count: 64), mime: "image/png", size: 3, filename: "a.png")
        let b = Attachment(id: String(repeating: "b", count: 64), mime: "application/pdf", size: 3, filename: "b.pdf")
        let doc = Doc(type: "doc", content: [DocModel.paragraph(DocModel.text("hi")), DocModel.image(a), DocModel.fileAttachment(b)])
        #expect(DocModel.attachmentIds(of: doc) == [a.id, b.id])
        let stripped = DocModel.removingAttachments(from: doc, notIn: [b.id])
        #expect(DocModel.attachmentIds(of: stripped) == [b.id])
        #expect(DocModel.plainText(of: stripped) == "hi\nb.pdf")
    }

    @Test("ISO dates format with milliseconds and Z, and parse back")
    func isoDates() throws {
        let d = Date(timeIntervalSince1970: 1_764_600_000.123)
        let s = ISODate.now(d)
        #expect(s == "2025-12-01T14:40:00.123Z")
        let parsed = try #require(ISODate.parse(s))
        #expect(abs(parsed.timeIntervalSince(d)) < 0.001)
        #expect(ISODate.parse("2025-12-01T14:40:00Z") != nil)
    }
}
