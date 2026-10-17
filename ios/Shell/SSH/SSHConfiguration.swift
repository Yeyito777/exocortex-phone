import Foundation

enum SSHConfiguration {
    static let host = "yeyito.dev"
    static let port = 22
    static let username = "yeyito"
    /// direct-tcpip targets are always loopback on whale; authorized_keys
    /// restricts which ports (permitopen) the device key may reach.
    static let targetHost = "127.0.0.1"

    /// Pinned `/etc/ssh/ssh_host_ed25519_key.pub` from yeyito.dev.
    /// Fingerprint: SHA256:vTKCtkw41IxsGtvaJQqyy4gBtDGDdwxW62ZmJvH1248
    static let pinnedHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBxKVmlXLgXIVSzApKYkWmMixoZC7CigVdtFGrTxCV8b"
    static let hostKeyFingerprint = SSHFingerprint.of(openSSHPublicKey: pinnedHostKey) ?? ""

    static let tcpConnectTimeout = 10.0
    /// Whole connect (TCP + key exchange + auth) deadline.
    static let connectDeadline = 20.0
    static let channelOpenTimeout = 10.0

    /// Keepalive cadence while connected. A probe unanswered for
    /// `keepaliveTimeout` drops the connection: dead links are found ≤ ~10 s.
    static let keepaliveInterval = 4.0
    static let keepaliveTimeout = 5.0
    /// Shorter deadline for the probe right after foreground / path changes.
    static let quickProbeTimeout = 3.0

    /// Per-channel receive window (see SSHConnection.establish). Larger
    /// windows raise bulk throughput but queue more data ahead of control
    /// replies on slow links; keepalives therefore also count inbound bytes.
    static let channelWindowBytes = 1 << 20

    static let backoffInitial = 0.5
    static let backoffCap = 15.0
}
