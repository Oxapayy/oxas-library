import XCTest
import Security
@testable import OxasLibrary

final class VaultTests: XCTestCase {
    private var folder: URL!

    override func setUp() {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("vault-\(UUID().uuidString)", isDirectory: true)
    }
    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    func testSecretsRoundTripInFilesAndStaySeparatedByAccount() throws {
        let guest = Vault(directory: folder), account = Vault(directory: folder)
        account.namespace = "owner:"
        try guest.write(Data("guest".utf8), key: "catalog-key")
        try account.write(Data("account".utf8), key: "catalog-key")
        XCTAssertEqual(try guest.read("catalog-key"), Data("guest".utf8))
        XCTAssertEqual(try account.read("catalog-key"), Data("account".utf8))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).count, 2)
        try guest.remove("catalog-key")
        XCTAssertNil(try guest.read("catalog-key"))
        XCTAssertEqual(try account.read("catalog-key"), Data("account".utf8))
    }

    func testAKeychainSecretFromAnOlderVersionMovesToAFileOnce() throws {
        let account = "migration-\(UUID().uuidString)"
        let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.oxas.library", kSecAttrAccount as String: account, kSecValueData as String: Data("old".utf8)]
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw XCTSkip("The test host has no Keychain access.") }
        let vault = Vault(directory: folder)
        XCTAssertEqual(try vault.read(account), Data("old".utf8))
        var result: CFTypeRef?
        let lookup: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "app.oxas.library", kSecAttrAccount as String: account, kSecReturnData as String: true]
        XCTAssertEqual(SecItemCopyMatching(lookup as CFDictionary, &result), errSecItemNotFound)
        XCTAssertEqual(try vault.read(account), Data("old".utf8))
    }
}
