import os
from streampay import Client

client = Client(
    contract_id="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    admin_contract_id=os.environ.get("ADMIN_CONTRACT_ID"),
    rpc_url="https://soroban-testnet.stellar.org",
)

result = client.admin.core_contract()
