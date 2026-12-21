import Foundation

/**
 * Smoke coverage for the generated UniFFI surface. Each function below maps to one
 * cell of the CI matrix (platform x binding surface); see sdks/mobile/README.md.
 */

/** Canned XDR responses so the smoke cells can run end to end. */
class SmokeTransport: RpcReadTransport, @unchecked Sendable {
    func simulate(contractId: String, functionName: String, argsJson: String) throws -> String {
        switch functionName {
        case "get_stream":
            return "AAAAEQAAAAEAAAALAAAADwAAAApjYW5jZWxhYmxlAAAAAAAAAAAAAAAAAA8AAAAHZGVwb3NpdAAAAAAKAEGJN0vGp++dsi0OVgQYkwAAAA8AAAAIZW5kX3RpbWUAAAAFAAAAAAAAA+gAAAAPAAAAAmlkAAAAAAAFAAAAAAAAAAEAAAAPAAAACXJlY2lwaWVudAAAAAAAABIAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAPAAAABnNlbmRlcgAAAAAAEgAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAA8AAAAKc3RhcnRfdGltZQAAAAAABQAAAAAAAAAAAAAADwAAAAZzdGF0dXMAAAAAABAAAAABAAAAAQAAAA8AAAAGQWN0aXZlAAAAAAAPAAAABXRva2VuAAAAAAAAEgAAAAFI8ba4vA1g9xQN1JthIPuvPNurKtrupjExPZ8LrpUy8QAAAA8AAAAKdXNlX29yYWNsZQAAAAAAAAAAAAAAAAAPAAAACXdpdGhkcmF3bgAAAAAAAAoAAAAAAAAAAAAAAAAAAAAA"
        case "available":
            return "AAAACgAAAAAAAAAAAAAAAAAAACo="
        case "recipient_streams", "sender_streams":
            return "AAAAEAAAAAEAAAAA"
        default:
            return ""
        }
    }
}

/** A transport that returns a canned contract error (code 5) so error mapping can be exercised. */
class ErrorTransport: RpcReadTransport, @unchecked Sendable {
    func simulate(contractId: String, functionName: String, argsJson: String) throws -> String {
        return "AAAAAgAAAAAAAAAF"
    }
}

/** Client construction cell. */
func streamPayClientConstructionSmoke() {
    let transport = SmokeTransport()
    let client = StreamPayMobile(contractId: "C...YOUR_CONTRACT", transport: transport)
    _ = client
}

/** Read call encoding cell. */
func streamPayReadCallEncodingSmoke() throws {
    let client = StreamPayMobile(contractId: "C...YOUR_CONTRACT", transport: SmokeTransport())
    let stream = try client.getStream(streamId: 1)
    let id: UInt64 = stream.id
    let status = stream.status
    let oracle: Bool? = stream.useOracle
    let available: String = try client.available(streamId: 1)
    let recipientIds: [UInt64] = try client.recipientStreams(
        recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        offset: 0,
        limit: 50
    )
    let senderIds: [UInt64] = try client.senderStreams(
        sender: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        offset: 0,
        limit: 50
    )
    _ = (id, status, oracle, available, recipientIds, senderIds)
    if available != "42" { throw NSError(domain: "smoke", code: 1, userInfo: [NSLocalizedDescriptionKey: "available mismatch: \(available)"]) }
}

/** Error mapping cell. */
func streamPayErrorMappingSmoke() throws {
    let client = StreamPayMobile(contractId: "C...YOUR_CONTRACT", transport: ErrorTransport())
    do {
        _ = try client.getStream(streamId: 2)
        throw NSError(domain: "smoke", code: 2, userInfo: [NSLocalizedDescriptionKey: "expected error, got success"])
    } catch let e as StreamPayError {
        switch e {
        case .StreamNotActive(_):
            break
        default:
            throw NSError(domain: "smoke", code: 3, userInfo: [NSLocalizedDescriptionKey: "expected StreamNotActive, got \(e)"])
        }
    }
}

/** Vector conformance subset cell. */
func streamPayVectorConformanceSmoke() throws {
    let client = StreamPayMobile(contractId: "C...YOUR_CONTRACT", transport: SmokeTransport())
    let view = try client.decodeGetStream(resultXdr:
        "AAAAEQAAAAEAAAALAAAADwAAAApjYW5jZWxhYmxlAAAAAAAAAAAAAAAAAA8AAAAHZGVwb3NpdAAAAAAKAEGJN0vGp++dsi0OVgQYkwAAAA8AAAAIZW5kX3RpbWUAAAAFAAAAAAAAA+gAAAAPAAAAAmlkAAAAAAAFAAAAAAAAAAEAAAAPAAAACXJlY2lwaWVudAAAAAAAABIAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAPAAAABnNlbmRlcgAAAAAAEgAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAA8AAAAKc3RhcnRfdGltZQAAAAAABQAAAAAAAAAAAAAADwAAAAZzdGF0dXMAAAAAABAAAAABAAAAAQAAAA8AAAAGQWN0aXZlAAAAAAAPAAAABXRva2VuAAAAAAAAEgAAAAFI8ba4vA1g9xQN1JthIPuvPNurKtrupjExPZ8LrpUy8QAAAA8AAAAKdXNlX29yYWNsZQAAAAAAAAAAAAAAAAAPAAAACXdpdGhkcmF3bgAAAAAAAAoAAAAAAAAAAAAAAAAAAAAA")
    let id: UInt64 = view.id
    let deposit: String = view.deposit
    _ = id
    if deposit != "340282366920938463463374607431768211" {
        throw NSError(domain: "smoke", code: 4, userInfo: [NSLocalizedDescriptionKey: "deposit mismatch: \(deposit)"])
    }
}

func runAll() throws {
    streamPayClientConstructionSmoke()
    try streamPayReadCallEncodingSmoke()
    try streamPayErrorMappingSmoke()
    try streamPayVectorConformanceSmoke()
}

@main
struct StreamPaySmokeMain {
    static func main() {
        do {
            try runAll()
            print("Swift smoke OK")
        } catch {
            print("Swift smoke FAILED: \(error)")
            exit(1)
        }
    }
}
