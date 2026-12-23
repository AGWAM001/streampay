struct Rpc;

fn claim() {
    let client = AdminReadClient::new(Rpc);
    let _ = client.withdraw_many(1);
}
