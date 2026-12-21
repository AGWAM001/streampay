//! Builds the `create_stream` arguments from the shared conformance vector.
//!
//! ```text
//! cargo run --quiet --example create_stream
//! ```

use std::path::PathBuf;

use serde_json::{json, Value};
use streampay_sdk::create_stream::CreateStreamBuilder;
use streampay_sdk::vectors::{decode_vector, Spec};

fn main() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let vector: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("vectors").join("create-stream.json"))
            .expect("readable create-stream vector"),
    )
    .expect("valid vector JSON");
    let spec = Spec::load(&root.join("spec").join("streampay.spec.json")).expect("readable spec");
    let decoded = decode_vector(&vector, &spec).expect("decodable vector");
    let expected = &decoded["transaction"]["args"];

    let args = CreateStreamBuilder::new()
        .sender(expected["sender"].as_str().expect("sender strkey"))
        .recipient(expected["recipient"].as_str().expect("recipient strkey"))
        .token(expected["token"].as_str().expect("token strkey"))
        .deposit_amount(
            expected["deposit_amount"]
                .as_str()
                .expect("deposit string")
                .parse::<i128>()
                .expect("deposit i128"),
        )
        .start_time(
            expected["start_time"]
                .as_str()
                .expect("start string")
                .parse::<u64>()
                .expect("start u64"),
        )
        .end_time(
            expected["end_time"]
                .as_str()
                .expect("end string")
                .parse::<u64>()
                .expect("end u64"),
        )
        .cancelable(expected["cancelable"].as_bool().expect("cancelable bool"))
        .build()
        .expect("valid vector arguments");

    let shape = json!({
        "sender": args.sender,
        "recipient": args.recipient,
        "token": args.token,
        "deposit_amount": args.deposit_amount.to_string(),
        "start_time": args.start_time.to_string(),
        "end_time": args.end_time.to_string(),
        "cancelable": args.cancelable,
    });
    assert_eq!(
        shape, *expected,
        "builder output must match the vector shape"
    );

    let encoded = args.encode().expect("encodable arguments");
    assert_eq!(encoded.len(), 7);
    println!(
        "{}",
        json!({
            "function": streampay_sdk::CREATE_STREAM,
            "args": shape,
            "scvals": encoded.len(),
        })
    );
}
