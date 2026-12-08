//! argv redaction and capping, applied at the source: nothing unredacted leaves the sensor.

use crate::model::REDACTED;
use regex::Regex;
use std::sync::OnceLock;

pub const MAX_ARGS: usize = 64;
pub const MAX_ARGV_BYTES: usize = 4096;

const SENSITIVE_KEYS: &[&str] = &[
    "password",
    "passwd",
    "pwd",
    "secret",
    "token",
    "apikey",
    "api_key",
    "api-key",
    "access_key",
    "accesskey",
    "auth",
    "credential",
    "private_key",
];

fn secret_formats() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"\bsk-[A-Za-z0-9_-]{20,}",
            r"|\bgh[pousr]_[A-Za-z0-9]{30,}",
            r"|\bgithub_pat_[A-Za-z0-9_]{22,}",
            r"|\bAKIA[0-9A-Z]{16}\b",
            r"|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]*)?",
            r"|\bhf_[A-Za-z0-9]{30,}",
            r"|\bxox[bp]-[A-Za-z0-9-]{10,}",
        ))
        .expect("secret format regex")
    })
}

fn url_password() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(://[^/\s:@]*:)[^@/\s]+(@)").expect("url password regex"))
}

fn sensitive_name(name: &str) -> bool {
    let lower = name.trim_start_matches('-').to_ascii_lowercase();
    !lower.is_empty() && SENSITIVE_KEYS.iter().any(|k| lower.contains(k))
}

fn redact_one(arg: &str) -> String {
    if let Some((key, _value)) = arg.split_once('=') {
        if sensitive_name(key) {
            return format!("{key}={REDACTED}");
        }
    }
    if secret_formats().is_match(arg) {
        return REDACTED.to_string();
    }
    url_password()
        .replace_all(arg, format!("${{1}}{REDACTED}${{2}}"))
        .into_owned()
}

/// Redacts secrets in an argument vector (without capping).
pub fn redact_argv(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut redact_next = false;
    for arg in args {
        if redact_next && !arg.starts_with('-') {
            out.push(REDACTED.to_string());
            redact_next = false;
            continue;
        }
        redact_next = false;
        let flag_like = arg.starts_with('-') && !arg.contains('=');
        if flag_like && sensitive_name(arg) {
            redact_next = true;
            out.push(arg.clone());
            continue;
        }
        out.push(redact_one(arg));
    }
    out
}

/// Redacts, then caps to MAX_ARGS arguments and MAX_ARGV_BYTES bytes. Returns (argv, truncated).
pub fn redact_and_cap(args: &[String]) -> (Vec<String>, bool) {
    let redacted = redact_argv(args);
    let mut out = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    for arg in redacted {
        if out.len() >= MAX_ARGS {
            truncated = true;
            break;
        }
        let room = MAX_ARGV_BYTES - total;
        if arg.len() > room {
            let mut cut = room;
            while cut > 0 && !arg.is_char_boundary(cut) {
                cut -= 1;
            }
            if cut > 0 {
                out.push(arg[..cut].to_string());
            }
            truncated = true;
            break;
        }
        total += arg.len();
        out.push(arg);
    }
    (out, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn key_value_arguments() {
        let out = redact_argv(&v(&[
            "app",
            "--Password=hunter2",
            "TOKEN=abc",
            "--port=80",
            "--api-key=zzz",
        ]));
        assert_eq!(
            out,
            [
                "app",
                &format!("--Password={REDACTED}"),
                &format!("TOKEN={REDACTED}"),
                "--port=80",
                &format!("--api-key={REDACTED}"),
            ]
        );
    }

    #[test]
    fn bare_flag_redacts_following_value() {
        let out = redact_argv(&v(&[
            "tool",
            "--auth-key",
            "tskey-abc",
            "--verbose",
            "--password",
            "-x",
        ]));
        assert_eq!(
            out,
            [
                "tool",
                "--auth-key",
                REDACTED,
                "--verbose",
                "--password",
                "-x"
            ]
        );
    }

    #[test]
    fn known_secret_formats() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123";
        let args = v(&[
            "sk-abcdefghijklmnopqrstuvwxyz",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "AKIAABCDEFGHIJKLMNOP",
            jwt,
            "hf_abcdefghijklmnopqrstuvwxyzABCDEF",
            "xoxb-1234567890-abcdef",
            "github_pat_11ABCDEFG0123456789_abcdef",
            "ordinary",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
        ]);
        let out = redact_argv(&args);
        assert!(out[..6].iter().all(|a| a == REDACTED), "{out:?}");
        assert_eq!(out[6], REDACTED);
        assert_eq!(out[7], "ordinary");
        assert_eq!(out[8], REDACTED);
    }

    #[test]
    fn url_passwords() {
        let out = redact_argv(&v(&[
            "postgres://bob:s3cr3t@db:5432/x",
            "https://example.com/a",
            "--proxy=socks5://u:p4ss@h:1080",
        ]));
        assert_eq!(out[0], format!("postgres://bob:{REDACTED}@db:5432/x"));
        assert_eq!(out[1], "https://example.com/a");
        assert_eq!(out[2], format!("--proxy=socks5://u:{REDACTED}@h:1080"));
    }

    #[test]
    fn caps() {
        let many: Vec<String> = (0..100).map(|i| format!("a{i}")).collect();
        let (out, truncated) = redact_and_cap(&many);
        assert_eq!((out.len(), truncated), (MAX_ARGS, true));
        let (out, truncated) = redact_and_cap(&["x".repeat(5000)]);
        assert_eq!((out[0].len(), truncated), (MAX_ARGV_BYTES, true));
        let (out, truncated) = redact_and_cap(&v(&["a", "b"]));
        assert_eq!((out.len(), truncated), (2, false));
    }
}
