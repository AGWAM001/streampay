# StreamPay Java SDK

Typed Java client for the StreamPay core (`StreamingPayments`) and admin
(`StreamAdmin`) Soroban contracts. Models, enums, union cases, event records,
operation methods, spec metadata and the error catalog are generated from
[`sdks/spec/streampay.spec.json`](../spec/streampay.spec.json); the runtime is
hand-written with **no third-party runtime dependencies** (no Jackson, Gson or
Stellar SDK).

- **Java baseline:** Java 17 (LTS), no preview features. The build compiles
  with `options.release = 17` on Temurin 17 in CI. Later JDKs are expected to
  run the same bytecode, but Java 17 is the supported minimum; raising the
  baseline is a major-version change announced in `CHANGELOG.md`.
- **Not published to Maven Central.** Use the Gradle build in this repository
  or publish it from your own fork; see [Publishing](#publishing-out-of-scope).
- Android/Kotlin mobile, a Spring Boot starter and Maven Central publishing are
  out of scope; mobile lives in [`sdks/mobile`](../mobile).

## Build and test

This repository does not check in a Gradle wrapper binary
(`gradle-wrapper.jar` is an opaque binary blob, so it is not committed).
Install a **system Gradle 8.10.2** and put `gradle` on your `PATH`; that is
the exact version the build is verified with. When you download the
distribution yourself, verify its SHA-256 against the checksum Gradle
publishes for `gradle-8.10.2-bin.zip` at
<https://gradle.org/release-checksums/> before unpacking it, and prefer a
package-manager or CI `setup-gradle` install that verifies the checksum for
you. Do not re-add a wrapper jar without also pinning
`distributionSha256Sum` in `gradle-wrapper.properties`.

From `sdks/java`:

```bash
gradle build            # compiles, runs unit + vector tests, runs the quickstart
gradle test             # JUnit 5 unit, taxonomy and vector-conformance tests
gradle runQuickstart    # compiles and runs the README quickstart against fixtures
```

Everything above is offline with respect to Stellar/Soroban: tests and the
quickstart use the checked-in `fixtures/get-stream-active.json` and the shared
`sdks/vectors/*.json` fixtures. There is no live testnet call. Gradle downloads
the JUnit test dependency on the first run.

The generated-client freshness gate is shared with the other SDKs:

```bash
# from the repository root
python3 sdks/generator/generate.py --check
```

Do not hand-edit files under `src/main/java/com/streampay/sdk/generated/` or
`src/main/java/com/streampay/sdk/model/`; change the spec and regenerate with
`python3 sdks/generator/generate.py`. The emitter is
`sdks/generator/emit_java.py`.

## Quickstart against fixtures

The full runnable example is
[`examples/com/streampay/sdk/examples/Quickstart.java`](./examples/com/streampay/sdk/examples/Quickstart.java).
It compiles and runs in CI (`gradle runQuickstart`) against
`fixtures/get-stream-active.json`:

```java
import com.streampay.sdk.*;
import com.streampay.sdk.model.Stream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.Map;
import java.util.concurrent.TimeUnit;

Map<String, Object> fixture = Json.parseObject(
    Files.readString(Path.of("fixtures/get-stream-active.json"), StandardCharsets.UTF_8));
ScVal fixtureResult = Xdr.decodeScValBase64((String) fixture.get("resultXdr"));
String contractId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4";

StreamPayClient client = new StreamPayClient(
    ClientConfig.builder()
        .contractId(contractId)
        .transport(request -> fixtureResult)
        .build());

Stream stream = client.getStream(BigInteger.ONE);
Stream same = client.getStreamAsync(BigInteger.ONE).get(5, TimeUnit.SECONDS);
System.out.println(stream.id() + " " + stream.deposit() + " " + stream.status());
```

Against Soroban RPC, omit `.transport(...)`; the default transport uses the JDK
`java.net.http.HttpClient` to call `simulateTransaction`:

```java
StreamPayClient client = new StreamPayClient(
    ClientConfig.builder().contractId(contractId).build());
Stream stream = client.getStream(BigInteger.ONE);
```

The admin client binds to the admin contract id:

```java
StreamAdminClient admin = new StreamAdminClient(
    ClientConfig.builder().adminContractId(adminContractId).build());
String governor = admin.governor();
```

## Clients and generated operations

`StreamPayClient` exposes every core entrypoint and `StreamAdminClient` exposes
every admin entrypoint from the spec (typed arguments and return values; one
Java class per core/admin contract, matching the contract split). Every read
path has a synchronous method and a `CompletableFuture` variant suffixed
`Async`, for example `getStream(BigInteger)` / `getStreamAsync(BigInteger)` and
`governor()` / `governorAsync()`.

Contract tuple returns decode to the `Tuple2`/`Tuple3`/`Tuple4` records in
`com.streampay.sdk` (for example `settleSwap` returns
`Tuple2<BigInteger, BigInteger>` and `resolveTemplateMapping` returns a
nullable `Tuple2<Long, Long>`).

Amounts, stream ids and timestamps wider than 32 bits use `BigInteger`
(`i128`/`u128`/`u64`) so no precision is lost. `u32` uses `long` to represent
the full unsigned range. Options are nullable references (`Boolean`, `String`,
or the generated record); vectors are immutable `List`s; contract enums are
generated enums with an `UNKNOWN` fallback for forward compatibility.

The bundled `ReadTransport` is a **read/simulation transport**: it builds an
unsigned invoke envelope with a dummy source and decodes the simulated result.
Generated mutating methods use the same transport hook; to sign and submit
transactions in a server backend, implement `ReadTransport` with your signing
and submission pipeline or place a gateway in front of Soroban RPC.

### Configuration

`ClientConfig.builder()` supports:

- `rpcUrl` (default `https://soroban-testnet.stellar.org`)
- `contractId` / `adminContractId`
- `requestTimeout(Duration)` (default 30 s, applied to connect and request)
- `retryPolicy(RetryPolicy)` (default 3 attempts, 250 ms base, 5 s cap,
  multiplier 2, full jitter; `RetryPolicy.none()` disables retries)
- `transport(ReadTransport)` and `executor(Executor)` (async default is the
  common fork-join pool)
- `header(name, value)` / `headers(Map)` for RPC headers such as an API token

`RetryPolicy` retries only errors the shared taxonomy marks retryable (network,
timeout before submission, rate limit). Contract errors and confirmation
timeouts are never retried automatically. `Retry-After` raises the retry floor
within `maxDelayMillis`. `Sleeper` and `jitter` hooks exist for deterministic
tests.

## Typed errors

Failures surface as `StreamPayException` with the canonical shared taxonomy
(`sdks/spec/error-taxonomy.json`, parity-tested in `TaxonomyParityTest`):

- `contractCode()` (or `-1` for synthetic errors), `errorName()`,
  `machineCode()`, `category()`, `isRetryable()`, `hint()`,
  `failureKind()` (`simulation`, `submission`, `inclusion`, `decode`,
  `transport`), `rpcMessage()`, `retryAfterMillis()`.

Unknown contract codes are forward-compatible: they become
`UnknownContractError` (`contract.unknown`, category `unknown`, not retryable)
instead of crashing the client. Unknown HTTP statuses and malformed responses
also classify as `unknown`.

## Events

```java
StreamPayEvents.StreamPayEvent event = EventDecoder.decodeEvent(eventXdrBase64);
if (event instanceof StreamPayEvents.Withdrawn withdrawn) {
    System.out.println(withdrawn.streamId() + " " + withdrawn.amount());
} else if (event instanceof StreamPayEvents.UnknownEvent unknown) {
    System.out.println("future event: " + unknown.topic());
}

List<StreamPayEvents.StreamPayEvent> events =
    EventDecoder.decodeEvents(eventXdrList, contractId);
```

`decodeEvents` drops system/diagnostic events and events from another contract.
Unknown event topics and non-contract event types return
`StreamPayEvents.UnknownEvent` with the raw topics and data, so newer contracts
do not crash parsers. Unknown struct map fields are ignored and unknown enum
tags decode to `UNKNOWN`.

## Thread safety and secrets

One `StreamPayClient` or `StreamAdminClient` instance is safe to share across
threads. Configuration, retry policy and descriptor tables are immutable; the
default HTTP transport uses a thread-safe `HttpClient`; per-request state stays
local. `StreamPayClientTest.sharedClientIsThreadSafeAcrossSyncAndAsyncReads`
exercises concurrent sync and async reads on one client.

The runtime performs no logging. Request headers and signing material are
never included in `InvocationRequest.toString()`, `ClientConfig.toString()`, or
exception messages, including across retries. A test passes a secret
`Authorization` header through a failing retried call and checks every exposed
string and the cause chain.

## Conformance vectors

`ConformanceTest` runs the Java decoder over every `sdks/vectors/*.json` and
compares the result with the recorded expectation. The same runner is used by
the cross-SDK orchestrator:

```bash
# from the repository root, after `gradle classes` in sdks/java
java -cp sdks/java/build/classes/java/main \
  com.streampay.sdk.conformance.ConformanceMain sdks/vectors
```

CI runs the Java build/tests/quickstart and the four-client conformance check
(TypeScript, Rust, Python, Java).

## Publishing (out of scope)

Publishing to Maven Central is not done in this repository change. The path
for maintainers is: own the `com.streampay` group id, add `maven-publish` plus
`signing` to `build.gradle`, enable `withSourcesJar()` / `withJavadocJar()`,
publish signed artifacts to the Sonatype Central Portal, then document
`implementation("com.streampay:streampay-java:0.3.0")`. Until then, consume the
package via a composite Gradle build, `includeBuild`, or a locally published
artifact.
