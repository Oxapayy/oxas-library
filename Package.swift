// swift-tools-version: 6.0
import PackageDescription
import Foundation

// The tests are kept off the public repository; include them only when the folder is present.
let hasTests = FileManager.default.fileExists(atPath: Context.packageDirectory + "/Tests/OxaCoreTests")
let package = Package(
    name: "OxaCore",
    platforms: [.macOS(.v14)],
    products: [.library(name: "OxaCore", targets: ["OxaCore"])],
    targets: [.target(name: "OxaCore")] + (hasTests ? [.testTarget(name: "OxaCoreTests", dependencies: ["OxaCore"])] : [])
)
