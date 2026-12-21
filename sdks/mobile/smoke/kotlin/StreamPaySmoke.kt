import uniffi.streampay.*

/** Canned XDR responses so the smoke cells can run end to end. */
class SmokeTransport : RpcReadTransport {
    override fun simulate(contractId: String, functionName: String, argsJson: String): String {
        return when (functionName) {
            "get_stream" -> "AAAAEQAAAAEAAAALAAAADwAAAApjYW5jZWxhYmxlAAAAAAAAAAAAAAAAAA8AAAAHZGVwb3NpdAAAAAAKAEGJN0vGp++dsi0OVgQYkwAAAA8AAAAIZW5kX3RpbWUAAAAFAAAAAAAAA+gAAAAPAAAAAmlkAAAAAAAFAAAAAAAAAAEAAAAPAAAACXJlY2lwaWVudAAAAAAAABIAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAPAAAABnNlbmRlcgAAAAAAEgAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAA8AAAAKc3RhcnRfdGltZQAAAAAABQAAAAAAAAAAAAAADwAAAAZzdGF0dXMAAAAAABAAAAABAAAAAQAAAA8AAAAGQWN0aXZlAAAAAAAPAAAABXRva2VuAAAAAAAAEgAAAAFI8ba4vA1g9xQN1JthIPuvPNurKtrupjExPZ8LrpUy8QAAAA8AAAAKdXNlX29yYWNsZQAAAAAAAAAAAAAAAAAPAAAACXdpdGhkcmF3bgAAAAAAAAoAAAAAAAAAAAAAAAAAAAAA"
            "available" -> "AAAACgAAAAAAAAAAAAAAAAAAACo="
            "recipient_streams", "sender_streams" -> "AAAAEAAAAAEAAAAA"
            else -> ""
        }
    }
}

/** A transport that returns a canned contract error (code 5) so error mapping can be exercised. */
class ErrorTransport : RpcReadTransport {
    override fun simulate(contractId: String, functionName: String, argsJson: String): String {
        return "AAAAAgAAAAAAAAAF"
    }
}

/** Client construction cell. */
fun streamPayClientConstructionSmoke() {
    val transport = SmokeTransport()
    val client = StreamPayMobile("C...YOUR_CONTRACT", transport)
    client.toString()
}

/** Read call encoding cell. */
fun streamPayReadCallEncodingSmoke() {
    val client = StreamPayMobile("C...YOUR_CONTRACT", SmokeTransport())
    val stream = client.getStream(1uL)
    val id: ULong = stream.id
    val status = stream.status
    val oracle: Boolean? = stream.useOracle
    val available: String = client.available(1uL)
    val recipientIds: List<ULong> = client.recipientStreams(
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        0u,
        50u,
    )
    val senderIds: List<ULong> = client.senderStreams(
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        0u,
        50u,
    )
    if (available != "42") throw IllegalStateException("available mismatch: $available")
}

/** Error mapping cell. */
fun streamPayErrorMappingSmoke() {
    val client = StreamPayMobile("C...YOUR_CONTRACT", ErrorTransport())
    try {
        client.getStream(2uL)
    } catch (e: StreamPayException) {
        // code 5 maps to StreamNotActive
        if (e !is StreamPayException.StreamNotActive) {
            throw IllegalStateException("expected StreamNotActive, got ${e::class}")
        }
    }
}

/** Vector conformance subset cell. */
fun streamPayVectorConformanceSmoke() {
    val client = StreamPayMobile("C...YOUR_CONTRACT", SmokeTransport())
    val view = client.decodeGetStream(
        "AAAAEQAAAAEAAAALAAAADwAAAApjYW5jZWxhYmxlAAAAAAAAAAAAAAAAAA8AAAAHZGVwb3NpdAAAAAAKAEGJN0vGp++dsi0OVgQYkwAAAA8AAAAIZW5kX3RpbWUAAAAFAAAAAAAAA+gAAAAPAAAAAmlkAAAAAAAFAAAAAAAAAAEAAAAPAAAACXJlY2lwaWVudAAAAAAAABIAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAPAAAABnNlbmRlcgAAAAAAEgAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAA8AAAAKc3RhcnRfdGltZQAAAAAABQAAAAAAAAAAAAAADwAAAAZzdGF0dXMAAAAAABAAAAABAAAAAQAAAA8AAAAGQWN0aXZlAAAAAAAPAAAABXRva2VuAAAAAAAAEgAAAAFI8ba4vA1g9xQN1JthIPuvPNurKtrupjExPZ8LrpUy8QAAAA8AAAAKdXNlX29yYWNsZQAAAAAAAAAAAAAAAAAPAAAACXdpdGhkcmF3bgAAAAAAAAoAAAAAAAAAAAAAAAAAAAAA",
    )
    val id: ULong = view.id
    val deposit: String = view.deposit
    if (deposit != "340282366920938463463374607431768211") throw IllegalStateException("deposit mismatch")
}

fun main() {
    streamPayClientConstructionSmoke()
    streamPayReadCallEncodingSmoke()
    streamPayErrorMappingSmoke()
    streamPayVectorConformanceSmoke()
    println("Kotlin smoke OK")
}
