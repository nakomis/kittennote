import Foundation

/// Where the app and the share extension keep their shared state.
public enum SharedContainer {
    public static let appGroup = "group.com.nakomis.kittennote"

    /// The App Group container, or Application Support when the group isn't available (an unsigned
    /// dev build has no entitlements; macOS also returns a URL without them).
    public static func directory(appGroup: String = appGroup) -> URL {
        if let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
            return url.appending(path: "KittenNote", directoryHint: .isDirectory)
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        return support.appending(path: "KittenNote", directoryHint: .isDirectory)
    }

    /// The store file for an environment — sandbox and prod never share a database.
    public static func storeURL(environment: String) -> URL {
        directory().appending(path: "kittennote-\(environment).sqlite")
    }

    public static func attachmentsDirectory() -> URL {
        directory().appending(path: "Attachments", directoryHint: .isDirectory)
    }
}

/// Build-time configuration baked into Info.plist from the xcconfig files (see apple/Config).
public struct AppEnvironment: Sendable, Hashable {
    public var name: String
    public var apiURL: URL
    public var cognitoDomain: String
    public var cognitoClientId: String
    public var keychainGroup: String?

    public init(name: String, apiURL: URL, cognitoDomain: String, cognitoClientId: String, keychainGroup: String?) {
        self.name = name
        self.apiURL = apiURL
        self.cognitoDomain = cognitoDomain
        self.cognitoClientId = cognitoClientId
        self.keychainGroup = keychainGroup
    }

    /// Reads `KN_ENV`, `KN_API_URL`, `KN_COGNITO_DOMAIN`, `KN_COGNITO_CLIENT_ID` and
    /// `KN_KEYCHAIN_GROUP` from the bundle's Info.plist.
    public static func fromBundle(_ bundle: Bundle = .main) -> AppEnvironment {
        func value(_ key: String) -> String? {
            guard let v = bundle.object(forInfoDictionaryKey: key) as? String, !v.isEmpty, !v.hasPrefix("$(") else {
                return nil
            }
            return v
        }
        let group = value("KN_KEYCHAIN_GROUP")
        return AppEnvironment(
            name: value("KN_ENV") ?? "sandbox",
            apiURL: URL(string: value("KN_API_URL") ?? "https://api.kittennote.sandbox.nakomis.com")!,
            cognitoDomain: value("KN_COGNITO_DOMAIN") ?? "login.sandbox.nakomis.com",
            cognitoClientId: value("KN_COGNITO_CLIENT_ID") ?? "",
            // An unsigned build leaves "$(AppIdentifierPrefix)" empty, giving a bare bundle id: still fine.
            keychainGroup: group)
    }

    public var isSandbox: Bool { name != "prod" }

    public var authConfig: AuthConfig { AuthConfig(domain: cognitoDomain, clientId: cognitoClientId) }
}
