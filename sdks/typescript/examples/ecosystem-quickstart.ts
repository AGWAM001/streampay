/**
 * Ecosystem quickstart — create a stream on testnet, wait for accrual,
 * then claim as the recipient. See docs/ECOSYSTEM_INTEGRATION.md.
 *
 * Prerequisites (testnet only; use throwaway keys):
 *   - STREAM_CONTRACT_ID: a deployed StreamPay core contract
 *   - TOKEN_CONTRACT_ID: a SEP-41/SAC token the sender holds
 *     (native XLM SAC works: `stellar contract id asset --network testnet
 *     --asset native`)
 *   - STELLAR_SECRET / RECIPIENT_SECRET: funded sender / recipient keys
 *   - RECIPIENT_ADDRESS: the recipient's G... address
 *   - The sender has approved the StreamPay contract as a spender for at
 *     least the deposit (+ protocol fee, if the deployment charges one).
 */
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { StreamPayClient, signerFromKeypair } from "@streampay/sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before running this example.`);
  return value;
}

const sender = Keypair.fromSecret(required("STELLAR_SECRET"));
const recipient = Keypair.fromSecret(required("RECIPIENT_SECRET"));
const contractId = required("STREAM_CONTRACT_ID");
const rpcUrl = "https://soroban-testnet.stellar.org";

const senderClient = new StreamPayClient({
  contractId,
  rpcUrl,
  networkPassphrase: Networks.TESTNET,
  signer: signerFromKeypair(sender),
});
const recipientClient = new StreamPayClient({
  contractId,
  rpcUrl,
  networkPassphrase: Networks.TESTNET,
  signer: signerFromKeypair(recipient),
});

// 3_600_000 smallest units over 3_600 seconds = exactly 1_000 units/second.
const now = Math.floor(Date.now() / 1000);
const streamId = await senderClient.createStream({
  sender: sender.publicKey(),
  recipient: required("RECIPIENT_ADDRESS"),
  token: required("TOKEN_CONTRACT_ID"),
  depositAmount: 3_600_000n,
  startTime: now + 5,
  endTime: now + 5 + 3_600,
  cancelable: true,
});
console.log(`stream_id=${streamId}`);

// Let roughly 30 seconds of accrual build up after the start time.
await new Promise((resolve) => setTimeout(resolve, 35_000));

const paid = await recipientClient.withdrawMax({ streamId });
console.log(`paid=${paid}`);
// Illustrative only: paid is about 30_000 (1_000/second). The exact value
// depends on the ledger timestamp when the claim lands.
