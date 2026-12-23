struct Rpc;

fn claim() {
    let client = ReadClient::new(Rpc);
    let _ = client.withdraw_many(1);
}
