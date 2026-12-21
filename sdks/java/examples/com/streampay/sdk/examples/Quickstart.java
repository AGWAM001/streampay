package com.streampay.sdk.examples;

import com.streampay.sdk.ClientConfig;
import com.streampay.sdk.Json;
import com.streampay.sdk.ScVal;
import com.streampay.sdk.StreamPayClient;
import com.streampay.sdk.Xdr;
import com.streampay.sdk.model.Stream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * README quickstart, runnable offline against the shared fixture. In a real
 * backend replace the fixture transport with the default Soroban RPC transport.
 */
public final class Quickstart {
    private Quickstart() {}

    public static void main(String[] args) throws Exception {
        Path fixturePath =
                args.length > 0
                        ? Path.of(args[0])
                        : Path.of("fixtures", "get-stream-active.json");
        Map<String, Object> fixture =
                Json.parseObject(Files.readString(fixturePath, StandardCharsets.UTF_8));
        ScVal fixtureResult =
                Xdr.decodeScValBase64((String) fixture.get("resultXdr"));
        @SuppressWarnings("unchecked")
        Map<String, Object> expected = (Map<String, Object>) fixture.get("expected");
        @SuppressWarnings("unchecked")
        Map<String, Object> transaction =
                (Map<String, Object>) expected.get("transaction");
        String contractId = (String) transaction.get("contract");

        ClientConfig config =
                ClientConfig.builder()
                        .contractId(contractId)
                        .transport(request -> fixtureResult)
                        .build();
        StreamPayClient client = new StreamPayClient(config);

        Stream stream = client.getStream(BigInteger.ONE);
        Stream asyncStream = client.getStreamAsync(BigInteger.ONE).get(5, TimeUnit.SECONDS);
        System.out.println(
                "stream " + stream.id()
                        + " deposit=" + stream.deposit()
                        + " status=" + stream.status());
        if (!stream.equals(asyncStream)
                || !stream.id().equals(BigInteger.ONE)
                || !stream.deposit()
                        .equals(new BigInteger("340282366920938463463374607431768211"))) {
            throw new IllegalStateException("quickstart fixture result mismatch");
        }
    }
}
