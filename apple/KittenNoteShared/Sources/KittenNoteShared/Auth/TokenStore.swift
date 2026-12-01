import Foundation
import Security

/// The Cognito tokens for the signed-in user.
public struct TokenSet: Codable, Sendable, Hashable {
    public var accessToken: String
    public var idToken: String
    public var refreshToken: String?
    /// When the ID/access tokens expire.
    public var expiresAt: Date

    public init(accessToken: String, idToken: String, refreshToken: String?, expiresAt: Date) {
        self.accessToken = accessToken
        self.idToken = idToken
        self.refreshToken = refreshToken
        self.expiresAt = expiresAt
    }

    /// Claims from the ID token (unverified — the API verifies; this is for display only).
    public var claims: [String: JSONValue] { JWT.claims(idToken) ?? [:] }
    public var sub: String? { claims["sub"]?.stringValue }
    public var email: String? { claims["email"]?.stringValue }
}

public enum JWT {
    public static func claims(_ jwt: String) -> [String: JSONValue]? {
        let parts = jwt.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var b64 = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64) else { return nil }
        return try? JSONDecoder().decode([String: JSONValue].self, from: data)
    }
}

public protocol TokenStore: Sendable {
    func load() throws -> TokenSet?
    func save(_ tokens: TokenSet) throws
    func clear()
}

public enum KeychainError: Error, Sendable {
    case unhandled(OSStatus)
}

/// Keychain storage in a shared access group, so the share extension can call the API with the
/// app's session. Uses the data-protection keychain on macOS too (the only one that honours access
/// groups).
///
/// If the access group isn't usable — an unsigned dev build has no keychain entitlements and gets
/// `errSecMissingEntitlement` — it falls back to the app's default group, so local builds still work
/// (just without sharing with the extension).
public struct KeychainTokenStore: TokenStore {
    public let service: String
    public let account: String
    public let accessGroup: String?

    public init(service: String = "com.nakomis.kittennote.tokens", account: String = "cognito", accessGroup: String?) {
        self.service = service
        self.account = account
        self.accessGroup = accessGroup
    }

    private func query(group: String?) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
        ]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    public func save(_ tokens: TokenSet) throws {
        let data = try JSONEncoder().encode(tokens)
        var status = write(data, group: accessGroup)
        if status == errSecMissingEntitlement, accessGroup != nil { status = write(data, group: nil) }
        guard status == errSecSuccess else { throw KeychainError.unhandled(status) }
    }

    private func write(_ data: Data, group: String?) -> OSStatus {
        let q = query(group: group)
        SecItemDelete(q as CFDictionary)
        var add = q
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil)
    }

    public func load() throws -> TokenSet? {
        var (status, data) = read(group: accessGroup)
        if status == errSecMissingEntitlement, accessGroup != nil { (status, data) = read(group: nil) }
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data else { throw KeychainError.unhandled(status) }
        return try JSONDecoder().decode(TokenSet.self, from: data)
    }

    private func read(group: String?) -> (OSStatus, Data?) {
        var q = query(group: group)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        return (status, item as? Data)
    }

    public func clear() {
        SecItemDelete(query(group: accessGroup) as CFDictionary)
        SecItemDelete(query(group: nil) as CFDictionary)
    }
}

/// For tests and previews.
public final class InMemoryTokenStore: TokenStore, @unchecked Sendable {
    private let lock = NSLock()
    private var tokens: TokenSet?

    public init(_ tokens: TokenSet? = nil) { self.tokens = tokens }

    public func load() throws -> TokenSet? { lock.withLock { tokens } }
    public func save(_ tokens: TokenSet) throws { lock.withLock { self.tokens = tokens } }
    public func clear() { lock.withLock { tokens = nil } }
}
