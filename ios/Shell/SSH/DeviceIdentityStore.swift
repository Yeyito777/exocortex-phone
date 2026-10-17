import Crypto
import Foundation
import Security

// Ported verbatim from exocortex-phone-client. The Keychain service, account
// and accessibility class MUST stay identical: installing over the old app
// reuses the key already authorised in whale's authorized_keys.

/// A device-local Ed25519 identity. The private key is generated on first use and
/// stored with a this-device-only Keychain accessibility class; it is never sent
/// to the server or included in the application bundle.
struct DeviceIdentity: @unchecked Sendable {
    let privateKey: Curve25519.Signing.PrivateKey
    let publicKeyOpenSSH: String

    /// OpenSSH-style `SHA256:<unpadded base64>` of the public-key blob.
    var fingerprint: String { SSHFingerprint.of(openSSHPublicKey: publicKeyOpenSSH) ?? "" }
}

enum SSHFingerprint {
    static func of(openSSHPublicKey: String) -> String? {
        let parts = openSSHPublicKey.split(separator: " ")
        guard parts.count >= 2, let blob = Data(base64Encoded: String(parts[1])) else { return nil }
        let digest = Data(SHA256.hash(data: blob)).base64EncodedString()
        return "SHA256:" + digest.replacingOccurrences(of: "=", with: "")
    }
}

enum DeviceIdentityError: LocalizedError {
    case keychain(OSStatus)
    case malformedKey

    var errorDescription: String? {
        switch self {
        case .keychain(let status):
            return "Keychain error \(status): \(SecCopyErrorMessageString(status, nil) as String? ?? "unknown")"
        case .malformedKey:
            return "The device SSH key stored in Keychain is malformed."
        }
    }
}

enum DeviceIdentityStore {
    private static let service = "dev.yeyito.exocortex-phone.ssh"
    private static let account = "device-ed25519-v1"

    static func loadOrCreate() throws -> DeviceIdentity {
        let privateKey: Curve25519.Signing.PrivateKey
        if let bytes = try readKeyData() {
            do {
                privateKey = try Curve25519.Signing.PrivateKey(rawRepresentation: bytes)
            } catch {
                throw DeviceIdentityError.malformedKey
            }
        } else {
            privateKey = Curve25519.Signing.PrivateKey()
            try saveKeyData(Data(privateKey.rawRepresentation))
        }

        return DeviceIdentity(
            privateKey: privateKey,
            publicKeyOpenSSH: openSSHPublicKey(for: Data(privateKey.publicKey.rawRepresentation))
        )
    }

    private static func readKeyData() throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw DeviceIdentityError.keychain(status)
        }
        return data
    }

    private static func saveKeyData(_ data: Data) throws {
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data
        ]
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw DeviceIdentityError.keychain(status)
        }
    }

    /// OpenSSH public-key blob: string("ssh-ed25519") + string(raw public key).
    private static func openSSHPublicKey(for rawKey: Data) -> String {
        let algorithm = Data("ssh-ed25519".utf8)
        var blob = Data()
        blob.appendSSHString(algorithm)
        blob.appendSSHString(rawKey)
        return "ssh-ed25519 \(blob.base64EncodedString()) exocortex-ios"
    }
}

private extension Data {
    mutating func appendSSHString(_ value: Data) {
        var length = UInt32(value.count).bigEndian
        Swift.withUnsafeBytes(of: &length) { append(contentsOf: $0) }
        append(value)
    }
}
