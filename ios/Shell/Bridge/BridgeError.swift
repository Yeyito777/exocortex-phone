import Foundation

/// Error codes from docs/BRIDGE.md. The JS promise rejects with "<code>: <message>".
struct BridgeError: Error, LocalizedError, Sendable {
    enum Code: String, Sendable {
        case unknownMethod = "unknown_method"
        case badParams = "bad_params"
        case unavailable
        case denied
        case cancelled
        case notConnected = "not_connected"
        case failed
    }

    let code: Code
    let message: String

    init(_ code: Code, _ message: String) {
        self.code = code
        self.message = message
    }

    var errorDescription: String? { message }
    var wireString: String { "\(code.rawValue): \(message)" }

    static func badParams(_ message: String) -> BridgeError { .init(.badParams, message) }
    static func failed(_ message: String) -> BridgeError { .init(.failed, message) }
    static func unavailable(_ message: String) -> BridgeError { .init(.unavailable, message) }

    /// Maps any error to a bridge error; non-bridge errors become `failed`.
    static func wrap(_ error: Error) -> BridgeError {
        if let error = error as? BridgeError { return error }
        if error is CancellationError { return .init(.cancelled, "Cancelled") }
        return .failed(error.localizedDescription)
    }
}

/// Typed accessors over a call's params object. Missing/mistyped required
/// fields throw `bad_params`.
struct BridgeParams: Sendable {
    let values: [String: JSONValue]

    init(_ value: JSONValue?) {
        values = value?.objectValue ?? [:]
    }

    subscript(key: String) -> JSONValue? {
        let value = values[key]
        return value == .null ? nil : value
    }

    func string(_ key: String) throws -> String {
        guard let value = self[key]?.stringValue else { throw BridgeError.badParams("\(key) must be a string") }
        return value
    }

    func optionalString(_ key: String) throws -> String? {
        guard let value = self[key] else { return nil }
        guard let string = value.stringValue else { throw BridgeError.badParams("\(key) must be a string") }
        return string
    }

    func bool(_ key: String) throws -> Bool {
        guard let value = self[key]?.boolValue else { throw BridgeError.badParams("\(key) must be a boolean") }
        return value
    }

    func optionalBool(_ key: String) throws -> Bool? {
        guard let value = self[key] else { return nil }
        guard let bool = value.boolValue else { throw BridgeError.badParams("\(key) must be a boolean") }
        return bool
    }

    func int(_ key: String) throws -> Int {
        guard let value = self[key]?.intValue else { throw BridgeError.badParams("\(key) must be a number") }
        return value
    }

    func optionalInt(_ key: String) throws -> Int? {
        guard let value = self[key] else { return nil }
        guard let int = value.intValue else { throw BridgeError.badParams("\(key) must be a number") }
        return int
    }

    func optionalDouble(_ key: String) throws -> Double? {
        guard let value = self[key] else { return nil }
        guard let double = value.doubleValue else { throw BridgeError.badParams("\(key) must be a number") }
        return double
    }

    func stringArray(_ key: String) throws -> [String] {
        guard let array = self[key]?.arrayValue else { throw BridgeError.badParams("\(key) must be an array of strings") }
        return try array.map {
            guard let string = $0.stringValue else { throw BridgeError.badParams("\(key) must be an array of strings") }
            return string
        }
    }

    func optionalStringArray(_ key: String) throws -> [String]? {
        self[key] == nil ? nil : try stringArray(key)
    }

    func object(_ key: String) throws -> [String: JSONValue] {
        guard let object = self[key]?.objectValue else { throw BridgeError.badParams("\(key) must be an object") }
        return object
    }
}
