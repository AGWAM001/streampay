from streampay import Client

client = Client(
    contract_id="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    rpc_url="https://soroban-testnet.stellar.org",
)

result = client.core_contract()
