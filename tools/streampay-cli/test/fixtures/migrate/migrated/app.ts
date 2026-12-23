import { StreamPayClient } from "@streampay/sdk";

export const client = new StreamPayClient({
  contractId: process.env.STREAMING_CONTRACT_ID!,
  adminContractId: process.env.ADMIN_CONTRACT_ID!,
  rpcUrl: "https://soroban-testnet.stellar.org",
});

export async function claimAll(streamId: bigint) {
  return client.admin.withdraw_many(streamId);
}
