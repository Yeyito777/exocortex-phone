import Foundation

/// A Sendable JSON value. Bridge params arrive as Foundation objects from
/// WebKit and results/events leave as Foundation objects; this type is the
/// typed, thread-safe form in between.
enum JSONValue: Sendable, Equatable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    /// Converts a WebKit/JSONSerialization object graph.
    init(foundation value: Any?) {
        switch value {
        case nil, is NSNull:
            self = .null
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                self = .bool(number.boolValue)
            } else if CFNumberIsFloatType(number) {
                let double = number.doubleValue
                if double.rounded() == double, abs(double) < 9.0e15 {
                    self = .int(Int(double))
                } else {
                    self = .double(double)
                }
            } else {
                self = .int(number.intValue)
            }
        case let string as String:
            self = .string(string)
        case let array as [Any]:
            self = .array(array.map { JSONValue(foundation: $0) })
        case let dictionary as [String: Any]:
            self = .object(dictionary.mapValues { JSONValue(foundation: $0) })
        case let date as Date:
            self = .double(date.timeIntervalSince1970 * 1000)
        default:
            self = .string(String(describing: value!))
        }
    }

    /// Foundation form accepted by WebKit replies, `callAsyncJavaScript`
    /// arguments and `JSONSerialization`.
    var foundation: Any {
        switch self {
        case .null: NSNull()
        case .bool(let value): NSNumber(value: value)
        case .int(let value): NSNumber(value: value)
        case .double(let value): NSNumber(value: value)
        case .string(let value): value as NSString
        case .array(let values): values.map(\.foundation) as NSArray
        case .object(let values): values.mapValues(\.foundation) as NSDictionary
        }
    }

    var stringValue: String? { if case .string(let value) = self { value } else { nil } }
    var boolValue: Bool? { if case .bool(let value) = self { value } else { nil } }
    var objectValue: [String: JSONValue]? { if case .object(let value) = self { value } else { nil } }
    var arrayValue: [JSONValue]? { if case .array(let value) = self { value } else { nil } }
    var doubleValue: Double? {
        switch self {
        case .int(let value): Double(value)
        case .double(let value): value
        default: nil
        }
    }
    var intValue: Int? {
        switch self {
        case .int(let value): value
        case .double(let value) where value.isFinite: Int(value)
        default: nil
        }
    }

    subscript(key: String) -> JSONValue? { objectValue?[key] }

    func jsonData() throws -> Data {
        try JSONSerialization.data(withJSONObject: foundation, options: [.fragmentsAllowed, .sortedKeys])
    }

    static func parse(_ data: Data) throws -> JSONValue {
        JSONValue(foundation: try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
    }

    /// Encodes any Encodable model into a JSONValue.
    static func encode<T: Encodable>(_ value: T) throws -> JSONValue {
        try parse(JSONEncoder().encode(value))
    }

    func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: jsonData())
    }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByFloatLiteral, ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral, ExpressibleByNilLiteral {
    init(stringLiteral value: String) { self = .string(value) }
    init(booleanLiteral value: Bool) { self = .bool(value) }
    init(integerLiteral value: Int) { self = .int(value) }
    init(floatLiteral value: Double) { self = .double(value) }
    init(dictionaryLiteral elements: (String, JSONValue)...) {
        self = .object(Dictionary(elements, uniquingKeysWith: { $1 }))
    }
    init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    init(nilLiteral: ()) { self = .null }
}

extension JSONValue {
    init(_ string: String?) { self = string.map { .string($0) } ?? .null }
    init(_ int: Int?) { self = int.map { .int($0) } ?? .null }
    init(_ double: Double?) { self = double.map { .double($0) } ?? .null }
    init(_ bool: Bool?) { self = bool.map { .bool($0) } ?? .null }
}

extension Dictionary where Key == String, Value == JSONValue {
    /// Drops `.null` entries so optional fields are omitted rather than `null`.
    var compacted: [String: JSONValue] { filter { $0.value != .null } }
}

/// Moves a non-Sendable UIKit/Foundation value across an isolation boundary
/// where the hand-off is known to be exclusive (picker results, images).
struct UncheckedSendable<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}
