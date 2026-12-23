use dsh_copilot_contracts::error::default_retryable;
use dsh_copilot_contracts::manifest::contract_manifest;
use serde_json::Value;

const GOLDEN: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/contracts/golden/v1.json"
));

fn golden() -> Value {
    serde_json::from_str(GOLDEN).expect("golden contract is valid JSON")
}

#[test]
fn rust_manifest_matches_language_neutral_golden() {
    let golden = golden();
    let actual = serde_json::to_value(contract_manifest()).expect("manifest serializes");
    let expected = serde_json::json!({
        "schemaVersion": golden["schemaVersion"],
        "versions": golden["versions"],
        "methods": golden["methods"],
        "errorCodes": golden["errorCodes"],
    });
    assert_eq!(actual, expected);
}

#[test]
fn rust_default_retryability_agrees_with_golden() {
    let golden = golden();
    let retryable: Vec<&str> = golden["errorCodes"]["retryableByDefault"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    for group in ["core", "memory", "media"] {
        for code in golden["errorCodes"][group].as_array().unwrap() {
            let code = code.as_str().unwrap();
            let parsed: dsh_copilot_contracts::error::DomainErrorCode =
                serde_json::from_value(Value::String(code.to_owned())).expect("known error code");
            assert_eq!(
                default_retryable(parsed),
                retryable.contains(&code),
                "retryability drifted for {code}"
            );
        }
    }
}
