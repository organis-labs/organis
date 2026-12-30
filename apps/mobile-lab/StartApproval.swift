import Foundation
import CryptoKit

struct StartChallenge: Decodable {
    let projectId, checkoutId, taskId, nonce: String
    let expires: Int64
    func stopBytes(host:String, room:String, command:String, run:String, attempt:String, cancel:String) throws -> Data {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let ids = [host,room,command,run,attempt,cancel,projectId,checkoutId,taskId,nonce]
        guard ids.allSatisfy({ UUID(uuidString:$0)?.uuidString.lowercased() == $0 }),
              expires > now, expires <= now + 60000 else { throw URLError(.badServerResponse) }
        return Data((["organis-lab-codex-stop-v1"] + ids + [String(expires)]).joined(separator:"/").utf8)
    }
    func bytes(host:String, room:String, command:String, message:String, text:String) throws -> Data {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let ids = [host,room,command,message,projectId,checkoutId,taskId,nonce]
        guard ids.allSatisfy({ UUID(uuidString:$0)?.uuidString.lowercased() == $0 }),
              expires > now, expires <= now + 60000 else { throw URLError(.badServerResponse) }
        let digest = SHA256.hash(data:Data(text.utf8)).map { String(format:"%02x",$0) }.joined()
        return Data(["organis-lab-codex-read-only-v1",host,room,command,message,digest,
                     projectId,checkoutId,taskId,nonce,String(expires)].joined(separator:"/").utf8)
    }
}

#if targetEnvironment(simulator)
import Security
import LocalAuthentication

struct StartReview: Identifiable {
    let entry: Entry
    let grant: StartChallenge
    var id: String { grant.nonce }
}

// This disposable sender has no Secure Enclave. Keep the software key
// under a biometric-current-set keychain policy, never in the room file.
enum LabApproval {
    static func query(_ account:String) -> [String:Any] {
        [kSecClass as String:kSecClassGenericPassword,
         kSecAttrService as String:"org.organis.roomlab.approval.v1",
         kSecAttrAccount as String:account]
    }
    static func enroll() throws -> (account:String, publicKey:String) {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,error:nil),
              let acl = SecAccessControlCreateWithFlags(nil,kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
                                                       .biometryCurrentSet,nil) else { throw URLError(.userAuthenticationRequired) }
        let account = UUID().uuidString.lowercased()
        let key = Curve25519.Signing.PrivateKey()
        var request = query(account)
        request[kSecAttrAccessControl as String] = acl
        request[kSecValueData as String] = key.rawRepresentation
        guard SecItemAdd(request as CFDictionary,nil) == errSecSuccess else { throw URLError(.cannotCreateFile) }
        return (account,key.publicKey.rawRepresentation.base64EncodedString())
    }
    static func remove(_ account:String) throws {
        let result = SecItemDelete(query(account) as CFDictionary)
        guard result == errSecSuccess || result == errSecItemNotFound else { throw URLError(.cannotRemoveFile) }
    }
    enum Purpose: String {
        case start = "확인한 메시지로 읽기 전용 작업을 한 번 시작합니다."
        case steer = "진행 중인 읽기 전용 작업에 추가 지시를 한 번 전달합니다."
        case stop = "선택한 작업의 현재 실행을 중단합니다."
    }
    static func sign(_ data:Data, account:String, purpose:Purpose) async throws -> String {
        let context = LAContext()
        defer { context.invalidate() }
        context.localizedFallbackTitle = ""
        guard try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
            localizedReason:purpose.rawValue) else {
            throw URLError(.userAuthenticationRequired)
        }
        var request = query(account)
        request[kSecUseAuthenticationContext as String] = context
        request[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary,&value) == errSecSuccess,
              let raw = value as? Data else { throw URLError(.userAuthenticationRequired) }
        return try Curve25519.Signing.PrivateKey(rawRepresentation:raw).signature(for:data).base64EncodedString()
    }
}
#endif
