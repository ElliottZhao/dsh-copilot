fn main() {
    if let Err(error) = dsh_copilot_strategy_worker::worker::run_stdio() {
        eprintln!("{}", serde_json::json!({"type":"fatal","error":error}));
        std::process::exit(1);
    }
}
