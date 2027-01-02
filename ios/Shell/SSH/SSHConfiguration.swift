import Foundation

enum SSHConfiguration {
    static let host = testing("EXO_SSH_HOST") ?? "yeyito.dev"
    static let port = testing("EXO_SSH_PORT").flatMap(Int.init) ?? 22
    static let username = "yeyito"
    /// direct-tcpip targets are always loopback on whale; authorized_keys
    /// restricts which ports (permitopen) the device key may reach.
    static let targetHost = "127.0.0.1"

    /// Pinned `/etc/ssh/ssh_host_ed25519_key.pub` from yeyito.dev.
    /// Fingerprint: SHA256:vTKCtkw41IxsGtvaJQqyy4gBtDGDdwxW62ZmJvH1248
    static let pinnedHostKey = testing("EXO_SSH_HOST_KEY") ?? "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBxKVmlXLgXIVSzApKYkWmMixoZC7CigVdtFGrTxCV8b"
    static let hostKeyFingerprint = SSHFingerprint.of(openSSHPublicKey: pinnedHostKey) ?? ""

    /// Simulator-only test hooks, so an app under test never reaches whale:
    /// `EXO_SSH_HOST`, `EXO_SSH_PORT` and `EXO_SSH_HOST_KEY` name a local sshd,
    /// `EXO_SSH_PORTS="46281=5361,46283=5363"` moves the forwarded ports to
    /// test copies. They stay for the launches iOS makes itself (a push, a
    /// tap on a notification), which carry no environment. Device builds
    /// ignore them.
    private static func testing(_ name: String) -> String? {
        #if targetEnvironment(simulator)
        let given = ProcessInfo.processInfo.environment[name]
        if let given { UserDefaults.standard.set(given, forKey: name) }
        return given ?? UserDefaults.standard.string(forKey: name)
        #else
        return nil
        #endif
    }

    private static let movedPorts: [Int: Int] = {
        let pairs = (testing("EXO_SSH_PORTS") ?? "").split(separator: ",").map { $0.split(separator: "=").compactMap { Int($0) } }
        return Dictionary(pairs.filter { $0.count == 2 }.map { ($0[0], $0[1]) }) { first, _ in first }
    }()

    static func targetPort(_ port: Int) -> Int { movedPorts[port] ?? port }

    static let tcpConnectTimeout = 10.0
    /// Whole connect (TCP + key exchange + auth) deadline.
    static let connectDeadline = 20.0
    static let channelOpenTimeout = 10.0

    /// Keepalive cadence while connected. A probe unanswered for
    /// `keepaliveTimeout` drops the connection: dead links are found ≤ ~10 s.
    static let keepaliveInterval = 4.0
    static let keepaliveTimeout = 5.0
    /// Shorter deadline for the probe after a path change.
    static let quickProbeTimeout = 3.0
    /// How long a woken link may take to answer, by how long it was silent
    /// (seconds). The keepalive never lets a running app get near these.
    static let wakeDeadlines: [(silence: Double, answer: Double)] = [(30, 0.9), (120, 0.6), (600, 0.35)]

    /// Per-channel receive window (see SSHConnection.establish). Larger
    /// windows raise bulk throughput but queue more data ahead of control
    /// replies on slow links; keepalives therefore also count inbound bytes.
    static let channelWindowBytes = 1 << 20

    static let backoffInitial = 0.5
    static let backoffCap = 15.0
}
