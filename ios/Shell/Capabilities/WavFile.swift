import Foundation

enum WavFile {
    /// A missing recordings folder is normal on first launch. A listing error
    /// must not be treated as proof that every recording has been removed.
    static func directoryContents(_ dir: URL) throws -> [String] {
        do {
            return try FileManager.default.contentsOfDirectory(atPath: dir.path)
        } catch CocoaError.fileReadNoSuchFile {
            return []
        }
    }

    /// A WAV whose header sizes were left as placeholders by a crash gets its
    /// real sizes. Returns the bytes of its `data` chunk, nil if it isn't a WAV.
    static func repairHeader(_ url: URL) -> Int? {
        guard let handle = try? FileHandle(forUpdating: url) else { return nil }
        defer { try? handle.close() }
        guard let fileSize = try? Int(handle.seekToEnd()), (try? handle.seek(toOffset: 0)) != nil,
              let head = try? handle.read(upToCount: 16_384), head.count >= 12,
              head.prefix(4) == Data("RIFF".utf8), head[8..<12] == Data("WAVE".utf8) else { return nil }
        func u32(_ o: Int) -> Int { (0..<4).reduce(0) { $0 | Int(head[o + $1]) << (8 * $1) } }
        func le32(_ v: Int) -> Data { Data((0..<4).map { UInt8((v >> (8 * $0)) & 0xFF) }) }
        var offset = 12
        while offset + 8 <= head.count {
            let size = u32(offset + 4)
            let body = offset + 8
            if head[offset..<offset + 4] == Data("data".utf8) {
                let actual = size == 0 || body + size > fileSize ? fileSize - body : size
                if actual != size || u32(4) != fileSize - 8 {
                    try? handle.seek(toOffset: 4); try? handle.write(contentsOf: le32(fileSize - 8))
                    try? handle.seek(toOffset: UInt64(offset + 4)); try? handle.write(contentsOf: le32(actual))
                }
                return actual
            }
            offset = body + size + (size & 1)
        }
        return nil
    }
}
