import Foundation

/// Ids — port of `packages/core/src/id.ts`.
public enum ULID {
    static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    /// A ULID: 48-bit millisecond timestamp + 80 random bits, Crockford base32. Sorts by creation time.
    /// Clients mint these for notes so a retried create is idempotent.
    public static func newId(now: Date = Date()) -> String {
        var t = UInt64(max(0, (now.timeIntervalSince1970 * 1000).rounded(.down)))
        var time = [Character](repeating: "0", count: 10)
        for i in stride(from: 9, through: 0, by: -1) {
            time[i] = alphabet[Int(t % 32)]
            t /= 32
        }
        var random = ""
        var rng = SystemRandomNumberGenerator()
        for _ in 0..<16 { random.append(alphabet[Int(rng.next() % 32)]) }
        return String(time) + random
    }

    public static func isId(_ value: String) -> Bool {
        value.wholeMatch(of: /[0-9A-HJKMNP-TV-Z]{26}/) != nil
    }

    public static func isSha256(_ value: String) -> Bool {
        value.wholeMatch(of: /[0-9a-f]{64}/) != nil
    }
}
