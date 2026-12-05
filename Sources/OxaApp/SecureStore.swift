import Foundation
import Security
import CryptoKit

/// Secrets (server logins, the account session and the local library key) live in
/// files inside this app's container: protected by iOS Data Protection, excluded
/// from backups and readable only on this device. Older versions kept them in the
/// Keychain; each one moves over the first time it is read.
final class Vault {
    var namespace = ""
    let directory: URL
    init(directory: URL? = nil) { self.directory = directory ?? Self.defaultDirectory }
    static let defaultDirectory: URL = {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)) ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("Oxa", isDirectory: true).appendingPathComponent("Secrets", isDirectory: true)
    }()
    private func file(_ key: String) -> URL {
        directory.appendingPathComponent(SHA256.hash(data: Data((namespace + key).utf8)).map { String(format: "%02x", $0) }.joined())
    }
    func read(_ key: String) throws -> Data? {
        let url = file(key)
        if FileManager.default.fileExists(atPath: url.path) {
            do { return try Data(contentsOf: url) } catch { throw OxaError.message("Secure storage is unavailable. Unlock your iPhone and try again.") }
        }
        guard let moved = try LegacyKeychain.read(namespace + key) else { return nil }
        try write(moved, key: key)
        LegacyKeychain.remove(namespace + key)
        return moved
    }
    func write(_ data: Data, key: String) throws {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var folder = directory; var values = URLResourceValues(); values.isExcludedFromBackup = true; try folder.setResourceValues(values)
            try data.write(to: file(key), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch { throw OxaError.message("Could not save to secure storage.") }
    }
    func remove(_ key: String) throws {
        let url = file(key)
        do { if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) } } catch { throw OxaError.message("Could not remove the saved credentials.") }
        LegacyKeychain.remove(namespace + key)
    }
    func credentials(_ id: UUID) throws -> Credentials {
        guard let data = try read(id.uuidString) else { throw OxaError.message("Reconnect this source in Settings.") }
        return try JSONDecoder().decode(Credentials.self, from: data)
    }
    func save(_ credentials: Credentials, id: UUID) throws { try write(JSONEncoder().encode(credentials), key: id.uuidString) }
}
/// Read-and-delete access to secrets saved by versions before 1.5. Nothing new is
/// written to the Keychain; once every item has moved, this finds nothing.
private enum LegacyKeychain {
    static let service = "app.oxas.library"
    static func read(_ account: String) throws -> Data? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw OxaError.message("Secure storage is unavailable. Unlock your iPhone and try again.") }
        return result as? Data
    }
    static func remove(_ account: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account] as CFDictionary)
    }
}
class EncryptedDisk {
    let vault: Vault
    let root: URL
    let mediaRoot: URL
    init(root: URL? = nil, mediaRoot: URL? = nil, vault: Vault = Vault()) throws {
        self.vault = vault
        self.root = try root ?? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("Oxa", isDirectory: true)
        self.mediaRoot = try mediaRoot ?? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("Downloads", isDirectory: true)
        for folder in [self.root, self.mediaRoot] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var excluded = folder; var values = URLResourceValues(); values.isExcludedFromBackup = true; try excluded.setResourceValues(values)
        }
    }
    private func key() throws -> SymmetricKey {
        if let data = try vault.read("catalog-key") { return SymmetricKey(data: data) }
        // Never replace a missing encryption key when a catalog already exists.
        if FileManager.default.fileExists(atPath: root.appendingPathComponent("library.sealed").path) { throw OxaError.message("The local library key is missing. Existing data has been preserved.") }
        let key = SymmetricKey(size: .bits256)
        try vault.write(key.withUnsafeBytes { Data($0) }, key: "catalog-key"); return key
    }
    func load() throws -> LibrarySnapshot {
        let path = root.appendingPathComponent("library.sealed")
        guard FileManager.default.fileExists(atPath: path.path) else { return LibrarySnapshot() }
        let data = try Data(contentsOf: path)
        return try JSONDecoder().decode(LibrarySnapshot.self, from: AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key()))
    }
    func loadNamed<T: Decodable>(_ name: String, as: T.Type) throws -> T? {
        guard name.range(of: "^[a-zA-Z0-9-]+$", options: .regularExpression) != nil else { throw OxaError.message("Invalid local storage name.") }
        let path = root.appendingPathComponent(name + ".sealed")
        guard FileManager.default.fileExists(atPath: path.path) else { return nil }
        return try JSONDecoder().decode(T.self, from: AES.GCM.open(AES.GCM.SealedBox(combined: Data(contentsOf: path)), using: key()))
    }
    func saveNamed<T: Encodable>(_ value: T, name: String) throws {
        guard name.range(of: "^[a-zA-Z0-9-]+$", options: .regularExpression) != nil else { throw OxaError.message("Invalid local storage name.") }
        let box = try AES.GCM.seal(JSONEncoder().encode(value), using: key())
        guard let bytes = box.combined else { throw OxaError.message("Could not encrypt local state.") }
        try bytes.write(to: root.appendingPathComponent(name + ".sealed"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    func removeNamed(_ name: String) throws {
        guard name.range(of: "^[a-zA-Z0-9-]+$", options: .regularExpression) != nil else { return }
        let path = root.appendingPathComponent(name + ".sealed")
        if FileManager.default.fileExists(atPath: path.path) { try FileManager.default.removeItem(at: path) }
    }
    func save(_ snapshot: LibrarySnapshot) throws {
        let encrypted = try AES.GCM.seal(JSONEncoder().encode(snapshot), using: key())
        guard let data = encrypted.combined else { throw OxaError.message("Could not encrypt the local library.") }
        try data.write(to: root.appendingPathComponent("library.sealed"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
