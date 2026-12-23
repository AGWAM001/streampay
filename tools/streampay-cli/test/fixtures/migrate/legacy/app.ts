import { StreamPayClient } from "@streampay/sdk";

export const client = new StreamPayClient({
  contractId: process.env.STREAMING_CONTRACT_ID!,
  rpcUrl: "https://soroban-testnet.stellar.org",
});

export async function claimAll(streamId: bigint) {
  return client.withdraw_many(streamId);
}
