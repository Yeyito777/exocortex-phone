import Foundation
@preconcurrency import NIO

struct TimeoutError: Error, LocalizedError {
    let what: String
    var errorDescription: String? { "\(what) timed out" }
}

/// Resumes exactly once, with whichever finishes first: `operation` or the
/// deadline. Unlike a task group this returns at the deadline even when the
/// operation (e.g. an un-cancellable NIO future) never completes; a late
/// result is discarded (`onLateSuccess` lets callers clean it up).
func withDeadline<T: Sendable>(
    _ seconds: Double,
    _ what: String,
    onLateSuccess: (@Sendable (T) -> Void)? = nil,
    operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    let gate = ResumeGate<T>()
    return try await withCheckedThrowingContinuation { continuation in
        gate.set(continuation)
        let task = Task {
            do {
                let value = try await operation()
                if !gate.resume(.success(value)) { onLateSuccess?(value) }
            } catch {
                gate.resume(.failure(error))
            }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
            if gate.resume(.failure(TimeoutError(what: what))) { task.cancel() }
        }
    }
}

extension EventLoopFuture where Value: Sendable {
    func get(timeout seconds: Double, _ what: String) async throws -> Value {
        try await withDeadline(seconds, what) { try await self.get() }
    }
}

private final class ResumeGate<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Error>?
    private var done = false

    func set(_ continuation: CheckedContinuation<T, Error>) {
        lock.lock(); defer { lock.unlock() }
        self.continuation = continuation
    }

    @discardableResult
    func resume(_ result: Result<T, Error>) -> Bool {
        lock.lock()
        guard !done, let continuation else { lock.unlock(); return false }
        done = true
        self.continuation = nil
        lock.unlock()
        continuation.resume(with: result)
        return true
    }
}
