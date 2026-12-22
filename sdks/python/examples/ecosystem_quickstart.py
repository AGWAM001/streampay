"""Ecosystem quickstart — create a stream on testnet, wait for accrual,
then claim as the recipient. See docs/ECOSYSTEM_INTEGRATION.md.

Prerequisites (testnet only; use throwaway keys):
  - STREAM_CONTRACT_ID: a deployed StreamPay core contract
  - TOKEN_CONTRACT_ID: a SEP-41/SAC token the sender holds
    (native XLM SAC works: `stellar contract id asset --network testnet
    --asset native`)
  - STELLAR_SECRET / RECIPIENT_SECRET: funded sender / recipient keys
  - RECIPIENT_ADDRESS: the recipient's G... address
  - The sender has approved the StreamPay contract as a spender for at
    least the deposit (+ protocol fee, if the deployment charges one).

Install (from a repository checkout, pinned to the in-repo release line):
  python -m pip install ./sdks/python "stellar-sdk>=12,<13"
"""

import os
import time

from stellar_sdk import Keypair

from streampay import (
    TESTNET_RPC_URL,
    Client,
    CreateStreamArgs,
    WithdrawMaxArgs,
    signer_from_stellar_sdk,
)


def required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"Set {name} before running this example.")
    return value


def main() -> int:
    sender = Keypair.from_secret(required("STELLAR_SECRET"))
    recipient = Keypair.from_secret(required("RECIPIENT_SECRET"))
    contract_id = required("STREAM_CONTRACT_ID")

    sender_client = Client(
        contract_id,
        rpc_url=TESTNET_RPC_URL,
        signer=signer_from_stellar_sdk(sender),
    )
    recipient_client = Client(
        contract_id,
        rpc_url=TESTNET_RPC_URL,
        signer=signer_from_stellar_sdk(recipient),
    )

    # 3_600_000 smallest units over 3_600 seconds = 1_000 units/second.
    now = int(time.time())
    stream_id = sender_client.create_stream(
        CreateStreamArgs(
            sender=sender.public_key,
            recipient=required("RECIPIENT_ADDRESS"),
            token=required("TOKEN_CONTRACT_ID"),
            deposit_amount=3_600_000,
            start_time=now + 5,
            end_time=now + 5 + 3_600,
            cancelable=True,
        )
    )
    print(f"stream_id={stream_id}")

    # Let roughly 30 seconds of accrual build up after the start time.
    time.sleep(35)

    paid = recipient_client.withdraw_max(WithdrawMaxArgs(stream_id=stream_id))
    print(f"paid={paid}")
    # Illustrative only: paid is about 30000 (1000/second). The exact value
    # depends on the ledger timestamp when the claim lands.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
