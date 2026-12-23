//! ISO-8601 UTC helpers matching the JavaScript `toISOString()` millisecond shape.
use chrono::{DateTime, SecondsFormat, Utc};

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value).ok().map(|value| value.with_timezone(&Utc))
}

pub fn canonical_iso(value: &str) -> Option<String> {
    parse_iso(value).map(|value| value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub fn format_iso(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}
