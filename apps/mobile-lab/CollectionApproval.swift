import Foundation
import CryptoKit

// The local pairing and selected operation supply this scope. Never derive
// the expected scope from the incoming challenge.
struct CollectionScope: Decodable, Equatable {
    let realmId, logicalProjectId, hostId, registrationId, checkoutId, deviceId: String
    let generation: Int64
    let operation, syncSpace: String
    let epoch: Int64
    let provider, stream: String?
    let recipients: String
    let writer: String?
    let expiresAt: Int64
}

struct CollectionReview {
    let scope: CollectionScope
    let expiresAt: Int64
    private let bytes: Data
    private let deadline: ContinuousClock.Instant

    private struct Header: Decodable {
        let domain, nonce: String
        let expiresAt: Int64
    }

    init(_ data: Data, expected: CollectionScope) throws {
        let deny = URLError(.badServerResponse)
        guard data.count <= 4096 else { throw deny }
        let decoder = JSONDecoder()
        let header = try decoder.decode(Header.self, from: data)
        let s = try decoder.decode(CollectionScope.self, from: data)
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let ids = [s.realmId,s.logicalProjectId,s.hostId,s.registrationId,s.checkoutId,s.deviceId,s.syncSpace]
        func uuid(_ id: String) -> Bool {
            UUID(uuidString:id)?.uuidString.lowercased() == id
        }
        guard s == expected, header.domain == "organis.collection.v1",
              header.expiresAt > now, header.expiresAt <= now + 60000,
              ids.allSatisfy(uuid), s.generation > 0, s.epoch > 0,
              s.generation <= 9007199254740991, s.epoch <= 9007199254740991,
              s.recipients.utf8.count == 64, s.recipients.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              header.nonce.utf8.count == 43,
              let nonce = Data(base64Encoded: header.nonce.replacingOccurrences(of:"-",with:"+")
                  .replacingOccurrences(of:"_",with:"/") + "="), nonce.count == 32,
              nonce.base64EncodedString().replacingOccurrences(of:"+",with:"-")
                  .replacingOccurrences(of:"/",with:"_") == header.nonce + "=" else { throw deny }
        if s.provider != nil || s.stream != nil {
            guard ["codex","claude"].contains(s.provider ?? ""), uuid(s.stream ?? "") else { throw deny }
        }
        switch s.operation {
        case "enroll-writer":
            guard s.writer == nil else { throw deny }
        case "read-record":
            guard s.provider != nil, let writer = s.writer, let key = Data(base64Encoded:writer),
                  key.count == 44, key.base64EncodedString() == writer,
                  key.prefix(12) == Data([48,42,48,5,6,3,43,101,112,3,33,0]) else { throw deny }
        default: throw deny
        }
        // Exact JSON.stringify wire order. All interpolated values have an
        // ASCII allowlist above. Reject duplicates, unknown fields and aliases.
        func quote(_ value: String?) -> String { value.map { "\"" + $0 + "\"" } ?? "null" }
        let fields: [(String,String)] = [
            ("domain",quote(header.domain)),("nonce",quote(header.nonce)),
            ("realmId",quote(s.realmId)),("logicalProjectId",quote(s.logicalProjectId)),
            ("hostId",quote(s.hostId)),("registrationId",quote(s.registrationId)),
            ("checkoutId",quote(s.checkoutId)),("deviceId",quote(s.deviceId)),
            ("generation",String(s.generation)),("operation",quote(s.operation)),
            ("syncSpace",quote(s.syncSpace)),("epoch",String(s.epoch)),
            ("provider",quote(s.provider)),("stream",quote(s.stream)),
            ("recipients",quote(s.recipients)),("writer",quote(s.writer)),("expiresAt",String(header.expiresAt))
        ]
        let wire = "{" + fields.map { quote($0.0) + ":" + $0.1 }.joined(separator:",") + "}"
        guard data == Data(wire.utf8) else { throw deny }
        scope = s
        expiresAt = header.expiresAt
        bytes = data
        deadline = ContinuousClock.now.advanced(by:.milliseconds(header.expiresAt - now))
    }

    func matches(expected: Data?, request: Data?) -> Bool {
        guard ContinuousClock.now < deadline,
              Int64(Date().timeIntervalSince1970 * 1000) < expiresAt,
              let expected, expected.count <= 4096, request == bytes,
              let current = try? JSONDecoder().decode(CollectionScope.self,from:expected)
        else { return false }
        return scope == current
    }

    func sign(using key: P256.Signing.PrivateKey, current: () -> Bool) throws -> Data {
        func check() throws {
            guard current(), ContinuousClock.now < deadline,
                  Int64(Date().timeIntervalSince1970 * 1000) < expiresAt else {
                throw URLError(.userAuthenticationRequired)
            }
        }
        try check()
        let signature = try key.signature(for:bytes).rawRepresentation
        try check()
        return signature
    }
}
