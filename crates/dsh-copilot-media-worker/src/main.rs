//! Fixed binary entry for the plugin-owned media worker. Speaks only length-prefixed CBOR on
//! stdin/stdout; diagnostics go to stderr through the sanitized logger. No sockets are opened.

use std::time::Duration;

use dsh_copilot_media_worker::protocol::DEFAULT_MAX_FRAME_BYTES;
use dsh_copilot_media_worker::server::{ServerOptions, run_stdio};
use dsh_copilot_media_worker::{isolation, log};

fn main() {
    // Hidden test-only descendant mode: inherits the parent worker process group / Job Object.
    if std::env::args().nth(1).as_deref() == Some("--descendant") {
        if !isolation::arm_descendant_parent_death_signal() {
            std::process::exit(0);
        }
        loop { std::thread::sleep(Duration::from_secs(3600)); }
    }

    log::install_panic_hook();
    if let Err(category) = isolation::init_process_isolation() {
        log::error_event("isolation_failed", category);
        std::process::exit(3);
    }
    log::event("isolated");

    let token = match std::env::var("DSH_MEDIA_WORKER_TOKEN") {
        Ok(token) if !token.is_empty() && token.len() <= 512 => token,
        _ => {
            log::error_event("config_invalid", "token");
            std::process::exit(2);
        }
    };
    let test_hooks = std::env::var("DSH_MEDIA_WORKER_TEST_HOOKS").map(|value| value == "1").unwrap_or(false);
    let media_db = std::env::var_os("DSH_MEDIA_DB_PATH").filter(|value| !value.is_empty()).map(std::path::PathBuf::from);
    let exit_code = run_stdio(ServerOptions {
        token,
        max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
        test_hooks,
        media_db,
    });
    std::process::exit(exit_code);
}
