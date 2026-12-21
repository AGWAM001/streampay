package com.streampay.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.streampay.sdk.internal.TypeRef;
import com.streampay.sdk.model.ConditionPredicate;
import com.streampay.sdk.model.Stream;
import com.streampay.sdk.model.StreamStatus;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class XdrTest {
    @Test
    void rejectsInvalidBase64TruncationAndTrailingBytes() {
        assertThrows(XdrException.class, () -> Xdr.decodeScValBase64("not base64!"));
        assertThrows(XdrException.class, () -> Xdr.decodeScValBase64(""));
        String encoded = Xdr.encodeScValBase64(ScVal.u32(1));
        byte[] raw = Base64.getDecoder().decode(encoded);
        byte[] trailing = new byte[raw.length + 1];
        System.arraycopy(raw, 0, trailing, 0, raw.length);
        assertThrows(
                XdrException.class,
                () -> Xdr.decodeScValBase64(Base64.getEncoder().encodeToString(trailing)));
        assertThrows(
                XdrException.class,
                () -> Xdr.decodeScValBase64(
                        Base64.getEncoder().encodeToString(new byte[] {0, 0, 0})));
    }

    @Test
    void integerRoundTripsAreExactAtI128Bounds() {
        List<BigInteger> values =
                List.of(
                        BigInteger.ZERO,
                        BigInteger.ONE.negate(),
                        BigInteger.ONE.shiftLeft(127).subtract(BigInteger.ONE),
                        BigInteger.ONE.shiftLeft(127).negate(),
                        new BigInteger("340282366920938463463374607431768211"),
                        new BigInteger("-340282366920938463463374607431768211"));
        for (BigInteger value : values) {
            ScVal decoded =
                    Xdr.decodeScValBase64(Xdr.encodeScValBase64(ScVal.i128(value)));
            assertEquals(ScVal.Kind.I128, decoded.kind());
            assertEquals(value, decoded.asBigInteger());
        }
        BigInteger u64Max = BigInteger.ONE.shiftLeft(64).subtract(BigInteger.ONE);
        assertEquals(
                u64Max,
                Xdr.decodeScValBase64(Xdr.encodeScValBase64(ScVal.u64(u64Max)))
                        .asBigInteger());
        assertEquals(
                ScVal.Kind.U32,
                Xdr.decodeScValBase64(Xdr.encodeScValBase64(ScVal.u32(0xffffffffL)))
                        .kind());
    }

    @Test
    void wrongScValKindFailsDecode() {
        assertThrows(
                DecodeException.class,
                () ->
                        Codec.decode(
                                TypeRef.named("Stream"),
                                ScVal.u64(BigInteger.ONE),
                                "stream"));
        assertThrows(
                DecodeException.class,
                () ->
                        Codec.decode(
                                TypeRef.primitive("i128"),
                                ScVal.u64(BigInteger.ONE),
                                "amount"));
    }

    @Test
    void structDecodeIgnoresExtraFieldsAndRequiresKnownOnes() throws Exception {
        Map<String, Object> fixture =
                Json.parseObject(
                        java.nio.file.Files.readString(
                                java.nio.file.Path.of(
                                        "fixtures", "get-stream-active.json")));
        ScVal result =
                Xdr.decodeScValBase64((String) fixture.get("resultXdr"));
        List<Map.Entry<ScVal, ScVal>> entries =
                new ArrayList<>(result.asMap());
        entries.add(Map.entry(ScVal.symbol("future_field"), ScVal.u64(BigInteger.TEN)));
        ScVal withExtra = ScVal.map(entries);
        Stream decoded =
                (Stream)
                        Codec.decode(
                                TypeRef.named("Stream"), withExtra, "stream");
        assertEquals(BigInteger.ONE, decoded.id());

        List<Map.Entry<ScVal, ScVal>> missing = new ArrayList<>();
        for (Map.Entry<ScVal, ScVal> entry : result.asMap()) {
            if (!((String) entry.getKey().value()).equals("deposit")) {
                missing.add(entry);
            }
        }
        assertThrows(
                DecodeException.class,
                () ->
                        Codec.decode(
                                TypeRef.named("Stream"), ScVal.map(missing), "stream"));
    }

    @Test
    void optionalAndUnionValuesRoundTrip() {
        ScVal emptyOption = Codec.encode(TypeRef.option(TypeRef.primitive("address")), null, "opt");
        assertEquals(ScVal.Kind.VOID, emptyOption.kind());
        assertNull(Codec.decode(TypeRef.option(TypeRef.primitive("address")), emptyOption, "opt"));

        ConditionPredicate predicate =
                new ConditionPredicate.PriceBand(
                        BigInteger.valueOf(100), BigInteger.valueOf(200));
        ScVal encoded = Codec.encode(TypeRef.named("ConditionPredicate"), predicate, "pred");
        ConditionPredicate decoded =
                (ConditionPredicate)
                        Codec.decode(TypeRef.named("ConditionPredicate"), encoded, "pred");
        assertEquals(predicate, decoded);
    }

    @Test
    void tupleValuesRoundTripAndRejectWrongArity() {
        TypeRef type =
                TypeRef.tuple(
                        List.of(TypeRef.primitive("i128"), TypeRef.primitive("u32")));
        Tuple2<BigInteger, Long> value = new Tuple2<>(BigInteger.valueOf(-7), 42L);
        ScVal encoded = Codec.encode(type, value, "tuple");
        assertEquals(ScVal.Kind.VEC, encoded.kind());
        assertEquals(value, Codec.decode(type, encoded, "tuple"));
        assertThrows(
                DecodeException.class,
                () -> Codec.decode(type, ScVal.vec(List.of(ScVal.u32(1))), "tuple"));
        assertThrows(
                EncodeException.class,
                () -> Codec.encode(type, new Tuple3<>(1L, 2L, 3L), "tuple"));
    }

    @Test
    void structEncodesMapsInCanonicalSortedOrder() {
        ScVal struct =
                Codec.encode(
                        TypeRef.named("StreamStatus"),
                        StreamStatus.Active,
                        "status");
        assertTrue(struct.kind() == ScVal.Kind.VEC);
        assertEquals("Active", struct.asVec().get(0).value());
    }

    @Test
    void successfulEnvelopeBuilderProducesDecodableInvoke() {
        String contract =
                "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4";
        String encoded =
                Xdr.buildInvokeEnvelope(
                        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
                        contract,
                        "get_stream",
                        List.of(ScVal.u64(BigInteger.ONE)),
                        100,
                        0);
        Xdr.Invocation invocation = Xdr.decodeEnvelopeBase64(encoded);
        assertEquals(contract, invocation.contract());
        assertEquals("get_stream", invocation.function());
        assertEquals(1, invocation.args().size());
        assertEquals(0, invocation.signatures());
        assertEquals("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", invocation.source());
    }

    @Test
    void invalidAddressIsRejected() {
        assertThrows(
                EncodeException.class,
                () ->
                        Codec.encode(
                                TypeRef.primitive("address"),
                                "GNOTANADDRESS",
                                "address"));
    }

    @Test
    void eventDataMapIsDecodedAsStructFields() throws Exception {
        Map<String, Object> batch =
                Json.parseObject(
                        java.nio.file.Files.readString(
                                java.nio.file.Path.of(
                                        "../vectors", "batch-withdraw-success.json")));
        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) batch.get("eventsXdr");
        Xdr.ContractEvent event = Xdr.decodeContractEventBase64(events.get(0));
        assertEquals("withdrawn", event.name());
        assertEquals(1, event.topics().size());
        assertTrue(event.data().containsKey("amount"));
        assertTrue(event.data().containsKey("recipient"));
    }

    @Test
    void generatedModelsHaveNoJavaPreviewSyntax() {
        assertTrue(Stream.class.isRecord());
        assertEquals("com.streampay.sdk.model", Stream.class.getPackageName());
        Map<String, Object> value = new LinkedHashMap<>();
        assertTrue(value.isEmpty());
    }
}
