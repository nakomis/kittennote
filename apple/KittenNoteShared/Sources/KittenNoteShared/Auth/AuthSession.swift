import CryptoKit
import Foundation

/// Cognito hosted-UI settings for this build (from Info.plist; see `AppEnvironment`).
public struct AuthConfig: Sendable, Hashable {
    /// e.g. `login.sandbox.nakomis.com`
    public var domain: String
    public var clientId: String
    public var redirectURI: String
    public var scopes: [String]

    public init(domain: String, clientId: String, redirectURI: String = "kittennote://loggedin",
                scopes: [String] = ["openid", "email", "profile"]) {
        self.domain = domain
        self.clientId = clientId
        self.redirectURI = redirectURI
        self.scopes = scopes
    }

    public var callbackScheme: String { URL(string: redirectURI)?.scheme ?? "kittennote" }
    var tokenURL: URL { URL(string: "https://\(domain)/oauth2/token")! }
}

/// One authorisation-code + PKCE attempt.
public struct PKCE: Sendable, Hashable {
    public let verifier: String
    public let challenge: String
    public let state: String

    public init() {
        verifier = Self.randomURLSafe(64)
        challenge = Self.challenge(for: verifier)
        state = Self.randomURLSafe(16)
    }

    public static func challenge(for verifier: String) -> String {
        Data(SHA256.hash(data: Data(verifier.utf8))).base64URLEncoded()
    }

    static func randomURLSafe(_ count: Int) -> String {
        var rng = SystemRandomNumberGenerator()
        return Data((0..<count).map { _ in UInt8.random(in: .min ... .max, using: &rng) }).base64URLEncoded()
    }
}

public enum AuthError: Error, Sendable, Equatable, LocalizedError {
    case signedOut
    case missingCode
    case stateMismatch
    /// Cognito rejected the refresh token (`invalid_grant`): the session is genuinely over.
    case sessionExpired
    case cognito(String)
    case notConfigured

    public var errorDescription: String? {
        switch self {
        case .signedOut: "You're signed out."
        case .missingCode: "Sign-in didn't return an authorisation code."
        case .stateMismatch: "Sign-in response didn't match the request."
        case .sessionExpired: "Your session has expired. Please sign in again."
        case .cognito(let m): "Sign-in failed: \(m)"
        case .notConfigured: "This build has no Cognito client id yet — run apple/scripts/set-config.sh."
        }
    }
}

/// Cognito session: builds the authorise URL, exchanges the code, refreshes tokens and hands out a
/// valid ID token. The browser step (`ASWebAuthenticationSession`) lives in the app layer, so this
/// is usable — and testable — anywhere, including the share extension (which only ever refreshes).
///
/// Lesson carried over from Recipator (RECP-58): only an explicit `invalid_grant` from Cognito ends
/// the session. A transport failure or a captive portal's HTML keeps the tokens, so the app stays
/// usable offline and syncs once the network is back.
public actor AuthSession {
    public let config: AuthConfig
    private let store: any TokenStore
    private let http: URLSession
    private var refreshTask: Task<TokenSet, Error>?

    public init(config: AuthConfig, store: any TokenStore, http: URLSession = .shared) {
        self.config = config
        self.store = store
        self.http = http
    }

    public var isConfigured: Bool { !config.clientId.isEmpty && !config.clientId.hasPrefix("REPLACE") }

    public func currentTokens() -> TokenSet? { try? store.load() }

    public func authorizeURL(pkce: PKCE) -> URL {
        var comps = URLComponents(string: "https://\(config.domain)/oauth2/authorize")!
        comps.queryItems = [
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "client_id", value: config.clientId),
            URLQueryItem(name: "redirect_uri", value: config.redirectURI),
            URLQueryItem(name: "scope", value: config.scopes.joined(separator: " ")),
            URLQueryItem(name: "state", value: pkce.state),
            URLQueryItem(name: "code_challenge", value: pkce.challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
        ]
        return comps.url!
    }

    /// Completes sign-in from the redirect the browser session returned.
    @discardableResult
    public func completeSignIn(callback: URL, pkce: PKCE) async throws -> TokenSet {
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if let error = items.first(where: { $0.name == "error" })?.value { throw AuthError.cognito(error) }
        guard items.first(where: { $0.name == "state" })?.value == pkce.state else { throw AuthError.stateMismatch }
        guard let code = items.first(where: { $0.name == "code" })?.value else { throw AuthError.missingCode }
        let data = try await tokenRequest([
            "grant_type": "authorization_code",
            "client_id": config.clientId,
            "code": code,
            "redirect_uri": config.redirectURI,
            "code_verifier": pkce.verifier,
        ]).0
        let tokens = try Self.parseTokenResponse(data, existingRefreshToken: nil)
        try store.save(tokens)
        return tokens
    }

    /// A current ID token, refreshing first if it expires within a minute. Concurrent callers share
    /// one refresh.
    public func idToken() async throws -> String {
        guard let tokens = try? store.load() else { throw AuthError.signedOut }
        if tokens.expiresAt > Date().addingTimeInterval(60) { return tokens.idToken }
        guard let refreshToken = tokens.refreshToken else { throw AuthError.sessionExpired }
        if let refreshTask { return try await refreshTask.value.idToken }
        let task = Task { try await self.refresh(using: refreshToken) }
        refreshTask = task
        defer { refreshTask = nil }
        return try await task.value.idToken
    }

    private func refresh(using refreshToken: String) async throws -> TokenSet {
        let (data, status) = try await tokenRequest([
            "grant_type": "refresh_token",
            "client_id": config.clientId,
            "refresh_token": refreshToken,
        ])
        if (400..<500).contains(status) {
            if Self.isDeadRefreshToken(data) {
                store.clear()
                throw AuthError.sessionExpired
            }
            throw APIError.transport("Sign-in service unavailable (\(status))")
        }
        guard (200..<300).contains(status) else { throw APIError.server(status: status, message: "Token refresh failed") }
        let tokens = try Self.parseTokenResponse(data, existingRefreshToken: refreshToken)
        try store.save(tokens)
        return tokens
    }

    public func signOut() {
        store.clear()
    }

    private func tokenRequest(_ form: [String: String]) async throws -> (Data, Int) {
        var req = URLRequest(url: config.tokenURL)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = Self.formEncode(form)
        do {
            let (data, response) = try await http.data(for: req)
            return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
    }

    static func formEncode(_ form: [String: String]) -> Data {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return form.sorted { $0.key < $1.key }
            .map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&")
            .data(using: .utf8)!
    }

    static func parseTokenResponse(_ data: Data, existingRefreshToken: String?) throws -> TokenSet {
        struct Response: Decodable {
            let access_token: String
            let id_token: String
            let refresh_token: String?
            let expires_in: Int
        }
        guard let r = try? JSONDecoder().decode(Response.self, from: data) else {
            let err = (try? JSONDecoder().decode([String: JSONValue].self, from: data))?["error"]?.stringValue
            throw AuthError.cognito(err ?? "unexpected token response")
        }
        return TokenSet(
            accessToken: r.access_token, idToken: r.id_token, refreshToken: r.refresh_token ?? existingRefreshToken,
            expiresAt: Date().addingTimeInterval(TimeInterval(r.expires_in)))
    }

    /// Only Cognito's JSON `{"error":"invalid_grant"}` means the refresh token is dead.
    static func isDeadRefreshToken(_ data: Data) -> Bool {
        (try? JSONDecoder().decode([String: JSONValue].self, from: data))?["error"]?.stringValue == "invalid_grant"
    }
}

extension Data {
    func base64URLEncoded() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
