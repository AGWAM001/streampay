"use client";

/**
 * Interactive docs playground (#822).
 *
 * Method explorer generated from the core+admin contract spec, typed argument
 * forms, simulate then submit against Stellar Testnet, an ephemeral funded
 * Testnet key or the connected wallet for signing, and copyable TS/Python/Rust/
 * curl snippets. Mainnet settings and mainnet passphrases are refused before
 * the form renders. URL state never includes keys or seeds.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Keypair,
  TransactionBuilder,
  rpc,
  type Transaction,
} from "@stellar/stellar-sdk";
import { useWallet } from "@/lib/wallet-context";
import {
  APP_CONTRACT_ID,
  APP_NETWORK_LABEL,
  TESTNET_PASSPHRASE,
  explorerTxUrl,
} from "@/lib/network";
import {
  CONTRACT_SPEC,
  SPEC_FUNCTIONS,
} from "@/lib/tx-builder/spec";
import { assessSandboxSafety } from "@/lib/tx-builder/safety";
import {
  SANDBOX_NETWORK_PASSPHRASE,
  SANDBOX_RPC_URL,
  buildTransaction,
} from "@/lib/tx-builder/transaction";
import { defaultArgsForFunction, type TxValue } from "@/lib/tx-builder/values";
import { summarizeExecution, summarizeSimulation } from "@/lib/tx-builder/report";
import ArgField from "@/components/tx-builder/ArgField";
import OutputPane, { type TxBuilderOutput } from "@/components/tx-builder/OutputPane";
import {
  PLAYGROUND_METHODS,
  PLAYGROUND_SPEC_SOURCE,
  countPlaygroundMethods,
  defaultArgsForPlaygroundMethod,
  findPlaygroundMethod,
  listPlaygroundMethods,
  type PlaygroundContract,
  type PlaygroundMethod,
} from "@/lib/playground/catalog";
import {
  decodePlaygroundState,
  playgroundShareUrl,
} from "@/lib/playground/state";
import {
  PLAYGROUND_SAMPLE_SOURCE,
  formatValidationIssues,
  validatePlaygroundCall,
} from "@/lib/playground/validation";
import {
  SNIPPET_LANGUAGES,
  generateSnippets,
  type SnippetLanguage,
} from "@/lib/playground/snippets";
import {
  assertTestnetPassphrase,
  isTestnetPassphrase,
} from "@/lib/playground/funding";

const CONFIGURED_PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE || TESTNET_PASSPHRASE;
const ADMIN_CONTRACT_ID = process.env.NEXT_PUBLIC_ADMIN_CONTRACT_ID || "";
const SAFETY = assessSandboxSafety(APP_NETWORK_LABEL, SANDBOX_RPC_URL);
const MAINNET_REFUSED =
  APP_NETWORK_LABEL !== "testnet" ||
  !isTestnetPassphrase(CONFIGURED_PASSPHRASE) ||
  !isTestnetPassphrase(SANDBOX_NETWORK_PASSPHRASE);

const EPHEMERAL_SIGNING_DOMAIN = "playground-ephemeral-testnet";

const COPY = {
  back: "← Back to StreamPay",
  kicker: "INTERACTIVE DOCS PLAYGROUND",
  title: "StreamPay method playground",
  intro:
    "Explore every core and admin contract method from the canonical spec, fill a typed form, simulate against Stellar Testnet, and submit with your wallet or an ephemeral Testnet key.",
  specNote: "Methods are generated from",
  testnetOnly: "Testnet only.",
  rpcLabel: "RPC:",
  blockedKicker: "PLAYGROUND REFUSED",
  blockedTitle: "Playground blocked",
  blockedHeading: "This playground only runs against Stellar Testnet.",
  blockedFix:
    "Set NEXT_PUBLIC_NETWORK=TESTNET, use an explicit Testnet or local Soroban RPC URL, and do not use a mainnet passphrase. No form is rendered while this refusal is active.",
  mainnetReason: "A mainnet or unknown network passphrase is refused.",
  explorerTitle: "Method explorer",
  searchLabel: "Search methods",
  searchPlaceholder: "Search by name or description",
  contractCore: "Core",
  contractAdmin: "Admin",
  methodCount: "methods",
  mutatingBadge: "write",
  readBadge: "read",
  sharedBadge: "shared",
  noMethods: "No methods match this search.",
  callTitle: "Call",
  contractIdLabel: "Contract ID",
  contractIdPlaceholder: "C...",
  sourceLabel: "Source account (simulation override)",
  sourcePlaceholder: "G... or leave blank",
  sourceHint:
    "Optional for simulation. Submitting uses the wallet or ephemeral Testnet key address.",
  argsTitle: "Arguments",
  noArgs: "This method takes no arguments.",
  resetArgs: "Reset arguments",
  signerTitle: "Signer",
  signerWallet: "Connected wallet",
  signerEphemeral: "Ephemeral Testnet key",
  walletConnected: "Connected wallet:",
  walletMissing: "Connect a wallet to submit with it, or use an ephemeral Testnet key.",
  walletConnectHint: "Connect a wallet from the header before submitting.",
  ephemeralEmpty: "No ephemeral key yet. The secret stays in browser memory only.",
  ephemeralGenerate: "Generate ephemeral key",
  ephemeralRegenerate: "Replace key",
  ephemeralClear: "Clear key",
  ephemeralFund: "Fund with Friendbot",
  ephemeralFunding: "Funding…",
  ephemeralFunded: "Ephemeral Testnet account is funded.",
  ephemeralAddressLabel: "Ephemeral Testnet account (public key)",
  ephemeralPrivacy:
    "The secret key never goes into the URL, local storage, or server requests. It is dropped when you clear the key or leave the page.",
  fundErrorPrefix: "Funding failed:",
  simulate: "Simulate",
  simulating: "Simulating…",
  submitWallet: "Sign and submit with wallet",
  submitEphemeral: "Sign and submit with ephemeral key",
  submitting: "Submitting…",
  explorer: "View transaction in Stellar Expert",
  shareTitle: "Shareable URL",
  shareHint:
    "The link carries the method and sanitized arguments only. Keys and seeds are never included.",
  copyLink: "Copy share link",
  copiedLink: "Share link copied.",
  snippetsTitle: "Copyable snippets",
  copySnippet: "Copy snippet",
  copiedSnippet: "Snippet copied.",
  outputTitle: "Result",
  validationPrefix: "Check the form:",
  busySnippetNote: "Unsigned transaction XDR is added after simulation. Before that, the curl snippet shows a placeholder.",
  snippetNote:
    "Snippets use the method, argument values, and contract ids above. Admin writes use the admin contract.",
};

const SNIPPET_LABELS: Record<SnippetLanguage, string> = {
  typescript: "TypeScript",
  python: "Python",
  rust: "Rust",
  curl: "curl",
};

const DEFAULT_CONTRACT: PlaygroundContract = "core";
const DEFAULT_METHOD_NAME =
  findPlaygroundMethod(DEFAULT_CONTRACT, "create_stream")?.name ??
  PLAYGROUND_METHODS.find((method) => method.contract === DEFAULT_CONTRACT)?.name ??
  "";

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function createRpcServer(): rpc.Server {
  return new rpc.Server(SANDBOX_RPC_URL, {
    allowHttp: SANDBOX_RPC_URL.startsWith("http://"),
  });
}

function BlockedPage({ reasons }: { reasons: string[] }) {
  return (
    <main className="wrap" style={{ maxWidth: 900 }}>
      <p>
        <Link href="/" style={{ color: "var(--accent2)", textDecoration: "none" }}>
          {COPY.back}
        </Link>
      </p>
      <div className="kicker mono" style={{ color: "var(--red)", letterSpacing: "0.15em" }}>
        {COPY.blockedKicker}
      </div>
      <h1>{COPY.blockedTitle}</h1>
      <div
        className="card"
        role="alert"
        style={{ borderColor: "var(--red)", background: "var(--status-danger-subtle)" }}
      >
        <h2 style={{ color: "var(--red)", marginTop: 0 }}>{COPY.blockedHeading}</h2>
        <ul>
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
        <p className="muted" style={{ marginBottom: 0 }}>
          {COPY.blockedFix}
        </p>
      </div>
    </main>
  );
}

export default function PlaygroundPage() {
  const reasons = [...SAFETY.reasons];
  if (MAINNET_REFUSED) {
    reasons.push(COPY.mainnetReason);
  }
  if (reasons.length > 0 || !SAFETY.safe) {
    return <BlockedPage reasons={reasons} />;
  }
  return <Playground />;
}

function Playground() {
  const { address, signTransaction } = useWallet();
  const [contract, setContract] = useState<PlaygroundContract>(DEFAULT_CONTRACT);
  const [methodName, setMethodName] = useState(DEFAULT_METHOD_NAME);
  const [query, setQuery] = useState("");
  const [coreContractId, setCoreContractId] = useState(APP_CONTRACT_ID);
  const [adminContractId, setAdminContractId] = useState(ADMIN_CONTRACT_ID);
  const [values, setValues] = useState<Record<string, TxValue>>(() =>
    defaultArgsForFunction(CONTRACT_SPEC, DEFAULT_METHOD_NAME),
  );
  const [source, setSource] = useState("");
  const [signerMode, setSignerMode] = useState<"wallet" | "ephemeral">("wallet");
  const [ephemeralAddress, setEphemeralAddress] = useState("");
  const [fundingState, setFundingState] = useState<"idle" | "funding" | "funded" | "error">("idle");
  const ephemeralKeypairRef = useRef<Keypair | null>(null);
  const [busy, setBusy] = useState<"idle" | "simulate" | "submit">("idle");
  const [output, setOutput] = useState<TxBuilderOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [snippetLanguage, setSnippetLanguage] = useState<SnippetLanguage>("typescript");
  const [copied, setCopied] = useState<"link" | "snippet" | null>(null);

  const methods = useMemo(
    () => listPlaygroundMethods({ contract, query }),
    [contract, query],
  );
  const method: PlaygroundMethod | undefined = useMemo(
    () => findPlaygroundMethod(contract, methodName) ?? methods[0],
    [contract, methodName, methods],
  );
  const currentContractId = contract === "admin" ? adminContractId : coreContractId;
  const effectiveSource = useMemo(() => {
    if (source.trim()) return source.trim();
    if (signerMode === "wallet" && address) return address;
    if (signerMode === "ephemeral" && ephemeralAddress) return ephemeralAddress;
    return PLAYGROUND_SAMPLE_SOURCE;
  }, [source, signerMode, address, ephemeralAddress]);

  useEffect(() => {
    const decoded = decodePlaygroundState(window.location.search);
    if (!decoded) return;
    const target = findPlaygroundMethod(decoded.contract, decoded.method);
    if (!target) return;
    // Share-link state lives in the URL (external system); hydrate once on mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setContract(target.contract);
    setMethodName(target.name);
    setValues({
      ...defaultArgsForFunction(CONTRACT_SPEC, target.name),
      ...decoded.args,
    });
    if (decoded.contractId) {
      if (target.contract === "admin") setAdminContractId(decoded.contractId);
      else setCoreContractId(decoded.contractId);
    }
    if (decoded.source) setSource(decoded.source);
  }, []);

  useEffect(() => {
    return () => {
      ephemeralKeypairRef.current = null;
    };
  }, []);

  const shareLink = useMemo(
    () =>
      playgroundShareUrl({
        contract,
        method: method?.name ?? "",
        args: values,
        contractId: currentContractId.trim() || undefined,
        source: source.trim() || undefined,
      }),
    [contract, method?.name, values, currentContractId, source],
  );

  const snippets = useMemo(() => {
    if (!method) return null;
    return generateSnippets({
      method,
      args: values,
      coreContractId: coreContractId.trim(),
      adminContractId: adminContractId.trim() || undefined,
      rpcUrl: SANDBOX_RPC_URL,
      source: source.trim() || undefined,
      unsignedXdr: output?.unsignedXdr,
    });
  }, [
    method,
    values,
    coreContractId,
    adminContractId,
    source,
    output?.unsignedXdr,
  ]);

  function clearMessages() {
    setError(null);
    setStatusMessage("");
    setCopied(null);
  }

  function selectContract(next: PlaygroundContract) {
    if (next === contract) return;
    const existing = findPlaygroundMethod(next, methodName);
    const fallback = listPlaygroundMethods({ contract: next })[0];
    const nextMethod = existing ?? fallback;
    setContract(next);
    if (nextMethod) {
      setMethodName(nextMethod.name);
      setValues(defaultArgsForFunction(CONTRACT_SPEC, nextMethod.name));
    }
    setOutput(null);
    clearMessages();
  }

  function selectMethod(next: PlaygroundMethod) {
    setMethodName(next.name);
    setValues(defaultArgsForFunction(CONTRACT_SPEC, next.name));
    setOutput(null);
    clearMessages();
  }

  function updateArg(name: string, next: TxValue) {
    setValues((previous) => ({ ...previous, [name]: next }));
    clearMessages();
  }

  function resetArgs() {
    if (!method) return;
    const defaults = defaultArgsForPlaygroundMethod(method) as Record<string, TxValue>;
    setValues(defaults);
    setOutput(null);
    clearMessages();
  }

  function generateEphemeral() {
    const keypair = Keypair.random();
    ephemeralKeypairRef.current = keypair;
    setEphemeralAddress(keypair.publicKey());
    setFundingState("idle");
    clearMessages();
  }

  function clearEphemeral() {
    ephemeralKeypairRef.current = null;
    setEphemeralAddress("");
    setFundingState("idle");
    clearMessages();
  }

  async function fundEphemeral() {
    if (!ephemeralAddress) return;
    setFundingState("funding");
    clearMessages();
    try {
      const response = await fetch("/api/playground/fund", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: ephemeralAddress }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        ok?: boolean;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || `${response.status}`);
      }
      setFundingState("funded");
      setStatusMessage(COPY.ephemeralFunded);
    } catch (cause) {
      setFundingState("error");
      setError(`${COPY.fundErrorPrefix} ${describeError(cause)}`);
    }
  }

  const validate = useCallback(
    (options: { requireSource: boolean; source: string }) => {
      if (!method) {
        setError(COPY.validationPrefix + " " + COPY.noMethods);
        return null;
      }
      const result = validatePlaygroundCall({
        spec: CONTRACT_SPEC,
        method,
        values,
        contractId: currentContractId,
        source: options.source,
        requireSource: options.requireSource,
      });
      if (!result.ok) {
        setError(`${COPY.validationPrefix} ${formatValidationIssues(result.issues)}`);
        return null;
      }
      return { contractId: currentContractId.trim() };
    },
    [method, values, currentContractId],
  );

  async function handleSimulate() {
    clearMessages();
    if (!method) return;
    // Mainnet passphrases must never reach simulation or signing.
    assertTestnetPassphrase(SANDBOX_NETWORK_PASSPHRASE);
    const checked = validate({ requireSource: false, source: effectiveSource });
    if (!checked) return;
    setBusy("simulate");
    setOutput(null);
    try {
      const tx = buildTransaction({
        spec: CONTRACT_SPEC,
        contractId: checked.contractId,
        source: effectiveSource,
        functionName: method.name,
        values,
      });
      const server = createRpcServer();
      const simulation = await server.simulateTransaction(tx);
      const summary = summarizeSimulation(simulation);
      setOutput({
        kind: "simulation",
        functionName: method.name,
        unsignedXdr: tx.toXDR(),
        simulation: summary,
      });
      if (!summary.ok) {
        setError(summary.error ?? "Simulation failed.");
      } else {
        setStatusMessage(
          summary.needsRestore
            ? "Simulation succeeded but needs a restore preamble before submit."
            : "Simulation succeeded against Stellar Testnet.",
        );
      }
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy("idle");
    }
  }

  async function handleSubmit() {
    clearMessages();
    if (!method) return;
    // Mainnet passphrases are refused hard before any signing call.
    assertTestnetPassphrase(SANDBOX_NETWORK_PASSPHRASE);
    if (!isTestnetPassphrase(CONFIGURED_PASSPHRASE)) {
      assertTestnetPassphrase(CONFIGURED_PASSPHRASE);
    }
    const signerAddress = signerMode === "wallet" ? address : ephemeralAddress;
    if (!signerAddress) {
      setError(
        signerMode === "wallet" ? COPY.walletMissing : COPY.ephemeralEmpty,
      );
      return;
    }
    if (signerMode === "ephemeral" && !ephemeralKeypairRef.current) {
      setError(COPY.ephemeralEmpty);
      return;
    }
    const checked = validate({ requireSource: true, source: signerAddress });
    if (!checked) return;
    setBusy("submit");
    setOutput(null);
    try {
      const server = createRpcServer();
      const account = await server.getAccount(signerAddress);
      const tx = buildTransaction({
        spec: CONTRACT_SPEC,
        contractId: checked.contractId,
        source: signerAddress,
        functionName: method.name,
        values,
        account,
      });
      const simulation = await server.simulateTransaction(tx);
      const summary = summarizeSimulation(simulation);
      if (!summary.ok) {
        setOutput({
          kind: "simulation",
          functionName: method.name,
          unsignedXdr: tx.toXDR(),
          simulation: summary,
        });
        setError(summary.error ?? "Simulation failed.");
        return;
      }
      const ready = rpc.assembleTransaction(tx, simulation).build();
      let signed: Transaction;
      if (signerMode === "wallet") {
        // @signing-scope purpose=playground-contract-call domain=none contract=user-selected-contract amount=bounded-by-args expiry=tx-timebounds replay=account-sequence
        const signedXdr = await signTransaction(ready.toXDR());
        signed = TransactionBuilder.fromXDR(
          signedXdr,
          SANDBOX_NETWORK_PASSPHRASE,
        ) as Transaction;
      } else {
        const keypair = ephemeralKeypairRef.current;
        if (!keypair) throw new Error(COPY.ephemeralEmpty);
        signed = ready;
        // @signing-scope purpose=playground-ephemeral-testnet-sign domain=playground-ephemeral-testnet contract=user-selected-contract amount=bounded-by-args expiry=tx-timebounds replay=account-sequence
        signed.sign(keypair);
      }
      const sent = await server.sendTransaction(signed);
      if (sent.status === "ERROR") {
        throw new Error(
          `Submit failed: ${JSON.stringify(sent.errorResult ?? sent.status)}`,
        );
      }
      let result: rpc.Api.GetTransactionResponse | null = null;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        result = await server.getTransaction(sent.hash);
        if (result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) break;
      }
      if (!result || result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        throw new Error(`Timed out waiting for transaction ${sent.hash}.`);
      }
      const execution = summarizeExecution(result);
      setOutput({
        kind: "execution",
        functionName: method.name,
        unsignedXdr: tx.toXDR(),
        preparedXdr: ready.toXDR(),
        simulation: summary,
        execution,
      });
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        setError("Execution failed on Testnet.");
      } else {
        setStatusMessage(`Submitted to Stellar Testnet: ${execution.hash}`);
      }
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy("idle");
    }
  }

  async function copyText(text: string, kind: "link" | "snippet") {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setStatusMessage(
        kind === "link" ? COPY.copiedLink : COPY.copiedSnippet,
      );
    } catch (cause) {
      setError(describeError(cause));
    }
  }

  const busyNow = busy !== "idle";
  const selectedContractIdLabel =
    contract === "admin" ? COPY.contractAdmin : COPY.contractCore;

  return (
    <main className="wrap" style={{ maxWidth: 1200 }}>
      <p>
        <Link href="/" style={{ color: "var(--accent2)", textDecoration: "none" }}>
          {COPY.back}
        </Link>
      </p>

      <div
        className="kicker mono"
        style={{ letterSpacing: "0.15em", color: "var(--accent2)" }}
      >
        {COPY.kicker}
      </div>
      <h1>{COPY.title}</h1>
      <p className="muted">
        {COPY.intro}{" "}
        {COPY.specNote} <code>{PLAYGROUND_SPEC_SOURCE}</code> —{" "}
        {SPEC_FUNCTIONS.length} {COPY.methodCount}.
      </p>

      <div
        className="card"
        style={{
          borderColor: "var(--status-warning-border)",
          background: "var(--status-warning-subtle)",
        }}
      >
        <strong style={{ color: "var(--amber)" }}>{COPY.testnetOnly}</strong>{" "}
        <span className="muted">
          {COPY.rpcLabel} <code>{SANDBOX_RPC_URL}</code>
        </span>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(220px, 300px) minmax(0, 1fr)",
          gap: 16,
          alignItems: "start",
        }}
      >
        <section className="card" aria-label={COPY.explorerTitle}>
          <h2 style={{ marginTop: 0 }}>{COPY.explorerTitle}</h2>
          <div className="row" role="group" aria-label={COPY.explorerTitle}>
            <button
              type="button"
              className="copy-btn"
              aria-pressed={contract === "core"}
              onClick={() => selectContract("core")}
              style={
                contract === "core"
                  ? { borderColor: "var(--accent)", color: "var(--accent)" }
                  : undefined
              }
            >
              {COPY.contractCore} ({countPlaygroundMethods("core")})
            </button>
            <button
              type="button"
              className="copy-btn"
              aria-pressed={contract === "admin"}
              onClick={() => selectContract("admin")}
              style={
                contract === "admin"
                  ? { borderColor: "var(--accent)", color: "var(--accent)" }
                  : undefined
              }
            >
              {COPY.contractAdmin} ({countPlaygroundMethods("admin")})
            </button>
          </div>
          <div style={{ marginTop: 10 }}>
            <label htmlFor="pg-search">{COPY.searchLabel}</label>
            <input
              id="pg-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={COPY.searchPlaceholder}
              autoComplete="off"
            />
          </div>
          <div
            style={{
              marginTop: 10,
              maxHeight: 460,
              overflow: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {methods.length === 0 && (
              <p className="muted">{COPY.noMethods}</p>
            )}
            {methods.map((entry) => {
              const active = method?.id === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  className="copy-btn"
                  aria-pressed={active}
                  onClick={() => selectMethod(entry)}
                  style={{
                    textAlign: "left",
                    justifyContent: "flex-start",
                    borderColor: active ? "var(--accent)" : "var(--line)",
                    color: active ? "var(--accent)" : undefined,
                  }}
                >
                  <span className="mono">{entry.name}</span>{" "}
                  <span className="muted">
                    {entry.mutating ? COPY.mutatingBadge : COPY.readBadge}
                    {entry.shared ? ` · ${COPY.sharedBadge}` : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <div style={{ minWidth: 0 }}>
          {method && (
            <section className="card" aria-label={COPY.callTitle}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                  alignItems: "center",
                }}
              >
                <h2 style={{ margin: 0 }} className="mono">
                  {selectedContractIdLabel}.{method.name}
                </h2>
                <span className="muted">
                  {method.mutating ? COPY.mutatingBadge : COPY.readBadge}
                  {method.shared ? ` · ${COPY.sharedBadge}` : ""}
                </span>
              </div>
              {method.doc && (
                <p className="muted" style={{ marginTop: 8 }}>
                  {method.doc}
                </p>
              )}

              <div style={{ marginTop: 12 }}>
                <label htmlFor="pg-contract">
                  {COPY.contractIdLabel} ({selectedContractIdLabel})
                </label>
                <input
                  id="pg-contract"
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={COPY.contractIdPlaceholder}
                  value={currentContractId}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (contract === "admin") setAdminContractId(next);
                    else setCoreContractId(next);
                    clearMessages();
                  }}
                />
              </div>

              <div style={{ marginTop: 12 }}>
                <label htmlFor="pg-source">{COPY.sourceLabel}</label>
                <input
                  id="pg-source"
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={COPY.sourcePlaceholder}
                  value={source}
                  onChange={(event) => {
                    setSource(event.target.value);
                    clearMessages();
                  }}
                  aria-describedby="pg-source-hint"
                />
                <p id="pg-source-hint" className="muted" style={{ marginTop: 4 }}>
                  {COPY.sourceHint}
                </p>
              </div>

              <h3 style={{ marginTop: 18 }}>{COPY.argsTitle}</h3>
              {method.args.length === 0 ? (
                <p className="muted">{COPY.noArgs}</p>
              ) : (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSimulate();
                  }}
                >
                  {method.args.map((arg) => (
                    <ArgField
                      key={`${method.id}:${arg.name}`}
                      spec={CONTRACT_SPEC}
                      type={arg.type}
                      value={values[arg.name] ?? null}
                      onChange={(next) => updateArg(arg.name, next)}
                      label={arg.name}
                      path={`${method.name}.${arg.name}`}
                      walletAddress={address}
                    />
                  ))}
                </form>
              )}
              <div className="row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={resetArgs}
                >
                  {COPY.resetArgs}
                </button>
              </div>

              <h3 style={{ marginTop: 18 }}>{COPY.signerTitle}</h3>
              <div className="row" role="group" aria-label={COPY.signerTitle}>
                <button
                  type="button"
                  className="copy-btn"
                  aria-pressed={signerMode === "wallet"}
                  onClick={() => {
                    setSignerMode("wallet");
                    clearMessages();
                  }}
                  style={
                    signerMode === "wallet"
                      ? { borderColor: "var(--accent)", color: "var(--accent)" }
                      : undefined
                  }
                >
                  {COPY.signerWallet}
                </button>
                <button
                  type="button"
                  className="copy-btn"
                  aria-pressed={signerMode === "ephemeral"}
                  onClick={() => {
                    setSignerMode("ephemeral");
                    clearMessages();
                  }}
                  style={
                    signerMode === "ephemeral"
                      ? { borderColor: "var(--accent)", color: "var(--accent)" }
                      : undefined
                  }
                >
                  {COPY.signerEphemeral}
                </button>
              </div>

              {signerMode === "wallet" ? (
                <p className="muted" style={{ marginTop: 8 }}>
                  {address ? (
                    <>
                      {COPY.walletConnected} <code>{address}</code>
                    </>
                  ) : (
                    COPY.walletMissing
                  )}
                </p>
              ) : (
                <div style={{ marginTop: 8 }}>
                  {ephemeralAddress ? (
                    <>
                      <label htmlFor="pg-ephemeral">
                        {COPY.ephemeralAddressLabel}
                      </label>
                      <input
                        id="pg-ephemeral"
                        type="text"
                        readOnly
                        value={ephemeralAddress}
                      />
                      <div className="row" style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className="copy-btn"
                          onClick={() => void fundEphemeral()}
                          disabled={fundingState === "funding"}
                        >
                          {fundingState === "funding"
                            ? COPY.ephemeralFunding
                            : COPY.ephemeralFund}
                        </button>
                        <button
                          type="button"
                          className="copy-btn"
                          onClick={generateEphemeral}
                        >
                          {COPY.ephemeralRegenerate}
                        </button>
                        <button
                          type="button"
                          className="copy-btn"
                          onClick={clearEphemeral}
                        >
                          {COPY.ephemeralClear}
                        </button>
                      </div>
                      {fundingState === "funded" && (
                        <p className="muted">{COPY.ephemeralFunded}</p>
                      )}
                    </>
                  ) : (
                    <div className="row">
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={generateEphemeral}
                      >
                        {COPY.ephemeralGenerate}
                      </button>
                      <span className="muted">{COPY.ephemeralEmpty}</span>
                    </div>
                  )}
                  <p className="muted" style={{ marginTop: 8 }}>
                    {COPY.ephemeralPrivacy}
                  </p>
                </div>
              )}

              <div className="row" style={{ marginTop: 16 }}>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={() => void handleSimulate()}
                  disabled={busyNow}
                >
                  {busy === "simulate" ? COPY.simulating : COPY.simulate}
                </button>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={() => void handleSubmit()}
                  disabled={busyNow}
                >
                  {busy === "submit"
                    ? COPY.submitting
                    : signerMode === "wallet"
                      ? COPY.submitWallet
                      : COPY.submitEphemeral}
                </button>
              </div>
            </section>
          )}

          {error && (
            <div
              className="card"
              role="alert"
              style={{
                borderColor: "var(--red)",
                background: "var(--status-danger-subtle)",
              }}
            >
              <p className="err" style={{ margin: 0 }}>
                {error}
              </p>
            </div>
          )}
          <p className="muted" role="status" aria-live="polite">
            {statusMessage}
          </p>

          <section className="card" aria-label={COPY.outputTitle} aria-live="polite">
            <OutputPane output={output} error={null} busy={busyNow} />
            {output?.execution?.hash && (
              <p style={{ marginBottom: 0 }}>
                <a
                  href={explorerTxUrl(output.execution.hash, "testnet")}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "var(--accent2)" }}
                >
                  {COPY.explorer}
                </a>
              </p>
            )}
          </section>

          <section className="card" aria-label={COPY.shareTitle}>
            <h2 style={{ marginTop: 0 }}>{COPY.shareTitle}</h2>
            <label htmlFor="pg-share">{COPY.shareTitle}</label>
            <div className="row">
              <input
                id="pg-share"
                type="text"
                readOnly
                value={shareLink}
                style={{ flex: 1, minWidth: 220 }}
              />
              <button
                type="button"
                className="copy-btn"
                onClick={() =>
                  void copyText(
                    typeof window !== "undefined"
                      ? new URL(shareLink, window.location.origin).toString()
                      : shareLink,
                    "link",
                  )
                }
              >
                {copied === "link" ? COPY.copiedLink : COPY.copyLink}
              </button>
            </div>
            <p className="muted" style={{ marginBottom: 0 }}>
              {COPY.shareHint}
            </p>
          </section>

          <section className="card" aria-label={COPY.snippetsTitle}>
            <h2 style={{ marginTop: 0 }}>{COPY.snippetsTitle}</h2>
            <div className="row" role="group" aria-label={COPY.snippetsTitle}>
              {SNIPPET_LANGUAGES.map((language) => (
                <button
                  key={language}
                  type="button"
                  className="copy-btn"
                  aria-pressed={snippetLanguage === language}
                  onClick={() => setSnippetLanguage(language)}
                  style={
                    snippetLanguage === language
                      ? { borderColor: "var(--accent)", color: "var(--accent)" }
                      : undefined
                  }
                >
                  {SNIPPET_LABELS[language]}
                </button>
              ))}
            </div>
            {snippets && (
              <>
                <pre
                  className="mono"
                  style={{
                    marginTop: 12,
                    padding: 10,
                    background: "var(--surface-inset)",
                    border: "1px solid var(--line)",
                    borderRadius: 8,
                    overflow: "auto",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontSize: 12,
                  }}
                >
                  {snippets[snippetLanguage]}
                </pre>
                <div className="row">
                  <button
                    type="button"
                    className="copy-btn"
                    onClick={() =>
                      void copyText(snippets[snippetLanguage], "snippet")
                    }
                  >
                    {copied === "snippet" ? COPY.copiedSnippet : COPY.copySnippet}
                  </button>
                  <span className="muted">
                    {output?.unsignedXdr
                      ? COPY.snippetNote
                      : COPY.busySnippetNote}
                  </span>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
