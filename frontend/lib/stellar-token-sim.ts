/**
 * Minimal Soroban simulation helper for token contract reads.
 * Used by asset-meta.ts to detect classic SAC assets (via the `issuer` method).
 *
 * This is a separate module so the heavy simulation path is only imported
 * when extended metadata resolution is triggered, keeping the main stellar.ts
 * bundle unaffected.
 */
import {
  Account,
  Networks,
  rpc,
  scValToNative,
  TransactionBuilder,
  Contract,
} from "@stellar/stellar-sdk";

const IS_MAINNET = process.env.NEXT_PUBLIC_NETWORK === "PUBLIC";

/**
 * RPC URL must be provided explicitly via NEXT_PUBLIC_SOROBAN_RPC_URL.
 * On mainnet we never fall back to a testnet endpoint — that would query
 * the wrong network silently. On testnet the public endpoint is a safe
 * default for development.
 */
const RPC_URL: string | null =
  process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ||
  (IS_MAINNET ? null : "https://soroban-testnet.stellar.org");

const NETWORK = IS_MAINNET ? Networks.PUBLIC : Networks.TESTNET;

const DUMMY_SOURCE = new Account(
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "0"
);

/**
 * Simulates a zero-argument read on a token contract.
 * Returns the decoded string value, or null on any failure (including
 * "method not found", which is how non-SAC tokens present).
 */
export async function simulateTokenRead(
  contractId: string,
  method: string
): Promise<string | null> {
  if (!RPC_URL) {
    // Mainnet with no explicit RPC URL — refuse to silently use the wrong
    // network. The caller treats null as "unknown", which is correct.
    throw new Error(
      "NEXT_PUBLIC_SOROBAN_RPC_URL is not set. " +
        "Provide a mainnet RPC URL — do not fall back to testnet on mainnet."
    );
  }
  try {
    const server = new rpc.Server(RPC_URL);
    const tx = new TransactionBuilder(DUMMY_SOURCE, {
      fee: "100",
      networkPassphrase: NETWORK,
    })
      .addOperation(new Contract(contractId).call(method))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return null;
    if (!sim.result?.retval) return null;
    const val = scValToNative(sim.result.retval);
    if (typeof val === "string" && val.trim()) return val.trim();
    return null;
  } catch {
    return null;
  }
}
