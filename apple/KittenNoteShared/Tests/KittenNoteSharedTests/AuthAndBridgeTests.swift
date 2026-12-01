import Foundation
import Testing

@testable import KittenNoteShared

private func jwt(_ claims: [String: JSONValue]) -> String {
    let body = try! JSONEncoder().encode(claims).base64URLEncoded()
    return "eyJhbGciOiJub25lIn0.\(body).sig"
}

@Suite("Auth")
struct AuthTests {
    let config = AuthConfig(domain: "login.test", clientId: "client123")

    @Test("PKCE challenge matches the RFC 7636 test vector")
    func pkceVector() {
        #expect(PKCE.challenge(for: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let p = PKCE()
        #expect(p.verifier.count >= 43)
        #expect(!p.verifier.contains("="))
    }

    @Test("Authorise URL carries code flow, PKCE and state")
    func authorizeURL() async {
        let session = AuthSession(config: config, store: InMemoryTokenStore())
        let pkce = PKCE()
        let url = await session.authorizeURL(pkce: pkce)
        let items = Dictionary(uniqueKeysWithValues: URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!.map { ($0.name, $0.value!) })
        #expect(url.host == "login.test")
        #expect(url.path == "/oauth2/authorize")
        #expect(items["response_type"] == "code")
        #expect(items["client_id"] == "client123")
        #expect(items["redirect_uri"] == "kittennote://callback")
        #expect(items["code_challenge"] == pkce.challenge)
        #expect(items["code_challenge_method"] == "S256")
        #expect(items["state"] == pkce.state)
    }

    @Test("Code exchange stores tokens; a mismatched state is refused")
    func exchange() async throws {
        let id = jwt(["sub": "abc", "email": "boots@example.com"])
        let http = MockURLProtocol.session { req, body in
            let form = String(decoding: body ?? Data(), as: UTF8.self)
            #expect(form.contains("grant_type=authorization_code"))
            #expect(form.contains("code=xyz"))
            #expect(form.contains("code_verifier="))
            let json = #"{"access_token":"a","id_token":"\#(id)","refresh_token":"r","expires_in":3600}"#
            return (200, [:], Data(json.utf8))
        }
        let store = InMemoryTokenStore()
        let session = AuthSession(config: config, store: store, http: http)
        let pkce = PKCE()
        await #expect(throws: AuthError.stateMismatch) {
            try await session.completeSignIn(callback: URL(string: "kittennote://callback?code=xyz&state=wrong")!, pkce: pkce)
        }
        let tokens = try await session.completeSignIn(
            callback: URL(string: "kittennote://callback?code=xyz&state=\(pkce.state)")!, pkce: pkce)
        #expect(tokens.email == "boots@example.com")
        #expect(tokens.sub == "abc")
        #expect(try await session.idToken() == id)
    }

    @Test("Expired tokens refresh once for concurrent callers, keeping the refresh token")
    func refresh() async throws {
        let calls = Counter()
        let http = MockURLProtocol.session { _, body in
            calls.increment()
            #expect(String(decoding: body ?? Data(), as: UTF8.self).contains("grant_type=refresh_token"))
            return (200, [:], Data(#"{"access_token":"a2","id_token":"id2","expires_in":3600}"#.utf8))
        }
        let store = InMemoryTokenStore(TokenSet(accessToken: "a", idToken: "id1", refreshToken: "r", expiresAt: .distantPast))
        let session = AuthSession(config: config, store: store, http: http)
        async let a = session.idToken()
        async let b = session.idToken()
        #expect(try await [a, b] == ["id2", "id2"])
        #expect(calls.value == 1)
        #expect(try store.load()?.refreshToken == "r")
    }

    @Test("Only invalid_grant ends the session; captive portals and outages keep the tokens")
    func refreshFailures() async throws {
        let expired = TokenSet(accessToken: "a", idToken: "id1", refreshToken: "r", expiresAt: .distantPast)

        let portal = MockURLProtocol.session { _, _ in (403, [:], Data("<html>Sign in to Wi-Fi</html>".utf8)) }
        let store1 = InMemoryTokenStore(expired)
        await #expect(throws: APIError.self) { try await AuthSession(config: config, store: store1, http: portal).idToken() }
        #expect(try store1.load() != nil)

        let offline = MockURLProtocol.session { _, _ in throw URLError(.notConnectedToInternet) }
        let store2 = InMemoryTokenStore(expired)
        await #expect(throws: APIError.self) { try await AuthSession(config: config, store: store2, http: offline).idToken() }
        #expect(try store2.load() != nil)

        let dead = MockURLProtocol.session { _, _ in (400, [:], Data(#"{"error":"invalid_grant"}"#.utf8)) }
        let store3 = InMemoryTokenStore(expired)
        await #expect(throws: AuthError.sessionExpired) { try await AuthSession(config: config, store: store3, http: dead).idToken() }
        #expect(try store3.load() == nil)
    }

    @Test("No tokens means signed out")
    func signedOut() async {
        await #expect(throws: AuthError.signedOut) {
            try await AuthSession(config: config, store: InMemoryTokenStore()).idToken()
        }
    }
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    func increment() { lock.withLock { n += 1 } }
    var value: Int { lock.withLock { n } }
}

@Suite("API client")
struct APIClientTests {
    @Test("Sends the ID token and maps error statuses to typed errors")
    func errors() async throws {
        let session = MockURLProtocol.session { req, _ in
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tok")
            let status = Int(req.url!.lastPathComponent) ?? 500
            return (status, [:], Data(#"{"error":"e\#(status)","message":"m"}"#.utf8))
        }
        let api = APIClient(baseURL: URL(string: "https://api.test")!, session: session) { "tok" }
        await #expect(throws: APIError.notFound(code: "e404", message: "m")) { try await api.getNote(id: "404") }
        await #expect(throws: APIError.forbidden(message: "m")) { try await api.getNote(id: "403") }
        await #expect(throws: APIError.conflict(message: "m")) { try await api.getNote(id: "409") }
        await #expect(throws: APIError.tooLarge(message: "m")) { try await api.getNote(id: "413") }
        await #expect(throws: APIError.unauthorised) { try await api.getNote(id: "401") }
        await #expect(throws: APIError.server(status: 503, message: "m")) { try await api.getNote(id: "503") }
        #expect(APIError.server(status: 503, message: "").isTransient)
        #expect(!APIError.notFound(code: "", message: "").isTransient)
    }

    @Test("Query parameters are encoded and empty ones dropped")
    func query() async throws {
        let seen = LockedBox<URL?>(nil)
        let session = MockURLProtocol.session { req, _ in
            seen.set(req.url)
            return (200, [:], Data(#"{"items":[]}"#.utf8))
        }
        let api = APIClient(baseURL: URL(string: "https://api.test")!, session: session) { "tok" }
        _ = try await api.search("black cat & co", notebookId: nil, tag: "", limit: 10)
        let url = try #require(seen.get())
        #expect(url.path == "/search")
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
        #expect(items.map(\.name) == ["limit", "q"])
        #expect(items.first { $0.name == "q" }?.value == "black cat & co")
    }
}

final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T
    init(_ value: T) { self.value = value }
    func set(_ v: T) { lock.withLock { value = v } }
    func get() -> T { lock.withLock { value } }
}

@Suite("Editor bridge")
struct EditorBridgeTests {
    @Test("Parses every JS → Swift message and rejects malformed ones")
    func parse() {
        #expect(EditorEvent.parse(["type": "ready"]) == .ready)
        let doc: [String: Any] = ["type": "doc", "content": [["type": "paragraph", "content": [["type": "text", "text": "Hi"]]]]]
        #expect(EditorEvent.parse(["type": "change", "doc": doc, "plainText": "Hi"])
            == .change(doc: DocModel.docFromPlainText("Hi"), plainText: "Hi"))
        let sha = String(repeating: "f", count: 64)
        #expect(EditorEvent.parse(["type": "requestAttachment", "id": sha]) == .requestAttachment(id: sha))
        #expect(EditorEvent.parse(["type": "requestAttachment", "id": "../etc/passwd"]) == nil)
        #expect(EditorEvent.parse(["type": "pickAttachment"]) == .pickAttachment)
        #expect(EditorEvent.parse(["type": "openLink", "href": "https://nakomis.com"]) == .openLink(URL(string: "https://nakomis.com")!))
        #expect(EditorEvent.parse(["type": "height", "value": NSNumber(value: 420.5)]) == .height(420.5))
        #expect(EditorEvent.parse(["type": "change"]) == nil)
        #expect(EditorEvent.parse(["nope": 1]) == nil)
        #expect(EditorEvent.parse("string") == nil)
    }

    @Test("An editor is always available: the bundle if built, else the placeholder")
    func bundleLocated() throws {
        let located = try #require(EditorBundle.locate())
        #expect(FileManager.default.fileExists(atPath: located.directory.appending(path: located.entry).path))
    }
}
