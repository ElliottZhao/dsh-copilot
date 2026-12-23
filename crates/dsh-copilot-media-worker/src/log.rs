//! Sanitized stderr logging. Logs only static event names and closed categories.

use std::io::Write;

/// Write one structured-ish log line to stderr. Never pass user data, paths or tokens here.
pub fn event(name: &str) {
    let mut stderr = std::io::stderr().lock();
    let _ = writeln!(stderr, "dsh-media-worker event={name}");
}

/// Log a static event with a closed error category (no free-form message).
pub fn error_event(name: &str, category: &str) {
    let mut stderr = std::io::stderr().lock();
    let _ = writeln!(stderr, "dsh-media-worker event={name} category={category}");
}

/// Replace the default panic hook so Rust never prints source paths or payload contents.
pub fn install_panic_hook() {
    std::panic::set_hook(Box::new(|_info| {
        error_event("panic", "internal");
    }));
}
