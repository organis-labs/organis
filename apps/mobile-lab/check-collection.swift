// Only for synthetic stdin fixtures. The generated key never leaves this process.
import Foundation
import CryptoKit
@main struct CheckCollection {
    static func emit(_ text:String) {
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }
    static func main() throws {
        let key = P256.Signing.PrivateKey()
        emit(key.publicKey.derRepresentation.base64EncodedString())
        while let expected = readLine(), let raw = readLine(), let mode = readLine() {
            do {
                let scope = try JSONDecoder().decode(CollectionScope.self,from:Data(expected.utf8))
                let review = try CollectionReview(Data(raw.utf8),expected:scope)
                var adjusted = try JSONSerialization.jsonObject(with:Data(expected.utf8)) as? [String:Any]
                adjusted?["expiresAt"] = review.expiresAt - 1000
                let shortened = try JSONSerialization.data(withJSONObject:adjusted ?? [:])
                var checks = 0
                let sig = try review.sign(using:key) {
                    checks += 1
                    if mode == "withdraw" && checks > 1 { return false }
                    let original = Data(raw.utf8)
                    let pairing = checks > 1 && mode == "shortened" ? shortened : Data(expected.utf8)
                    let changed = checks > 1
                    return mode != "inactive" && review.matches(
                        expected:changed && mode == "unpaired" ? nil : pairing,
                        request:changed && mode == "replaced" ? original + Data([32]) : original)

                }
                emit(sig.base64EncodedString())
            } catch { emit("denied") }
        }
    }
}
