import Foundation
import UIKit

@MainActor
enum DeviceInfo {
    static let shellVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    static let shellBuild = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0

    /// Hardware identifier, e.g. "iPhone17,1" (the simulated model in the simulator).
    static let model: String = {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
    }()

    static var systemVersion: String { UIDevice.current.systemVersion }
    static var name: String { UIDevice.current.name }
    static let vendorId = UIDevice.current.identifierForVendor?.uuidString ?? "unknown"

    #if targetEnvironment(simulator)
    static let isSimulator = true
    #else
    static let isSimulator = false
    #endif

    static var summary: String {
        "\(name) · \(model) · iOS \(systemVersion)\(isSimulator ? " · Simulator" : "")"
    }

    static var json: JSONValue {
        ["model": .string(model), "systemVersion": .string(systemVersion), "name": .string(name)]
    }
}
