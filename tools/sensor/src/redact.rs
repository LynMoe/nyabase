//! argv redaction and capping, applied at the source: nothing unredacted leaves the sensor.
//!
//! Layers, in order, for every argument: header values (`Authorization: …`, any header whose name is
//! sensitive), `Bearer`/`Basic` credentials, `name=value` with a sensitive name, URL userinfo and query
//! parameters, then well-known token formats. Bare flags with a sensitive name and the credential flags of
//! well-known tools (`CREDENTIAL_TOOLS`) redact the next argument. A redacted value is replaced entirely.

use crate::model::REDACTED;
use regex::Regex;
use std::sync::OnceLock;

pub const MAX_ARGS: usize = 64;
pub const MAX_ARGV_BYTES: usize = 4096;

/// Name tokens (split on `-`, `_`, `.`, case-folded) that mark a value as secret.
const SENSITIVE_TOKENS: &[&str] = &[
    "pass",
    "passwd",
    "pwd",
    "passin",
    "passout",
    "secret",
    "token",
    "auth",
    "key",
    "vkey",
    "apikey",
    "credential",
    "credentials",
    "bearer",
    "cookie",
];
/// Substrings of the separator-free name that mark it as secret (`--db-password`, `clientSecret`).
const SENSITIVE_SUBSTRINGS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "secret",
    "token",
    "credential",
    "authorization",
    "authentication",
    "apikey",
    "privatekey",
    "accesskey",
    "sessionkey",
    "signingkey",
    "masterkey",
    "encryptionkey",
    "cookie",
];
/// A name ending in one of these refers to a file, not to the secret itself.
const NON_SECRET_SUFFIXES: &[&str] = &["file", "path", "dir", "url"];

/// How a tool's credential flag carries the secret.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// The whole value is secret.
    Whole,
    /// `user:password`: the user is kept, the password is not.
    UserPass,
}

struct FlagSpec {
    flag: &'static str,
    kind: Kind,
    /// The value may be glued to the flag (`-pSECRET`, `-uuser:pw`).
    attached: bool,
    /// The value may be the next argument (`-p SECRET`). `mysql -p` alone means "prompt", so false there.
    separate: bool,
}

const fn spec(flag: &'static str, kind: Kind, attached: bool, separate: bool) -> FlagSpec {
    FlagSpec {
        flag,
        kind,
        attached,
        separate,
    }
}

/// Tools (matched on the basename of one of the first arguments) whose short flags carry credentials.
/// Long flags with sensitive names need no entry: the generic rules catch them. This is the only list.
/// Each entry: tool names, credential flags, and the other short flags that take a value (a cluster
/// stops being parsed at one: `-opool:3333` is a pool address, not an `-o` flag followed by flags).
const CREDENTIAL_TOOLS: &[(&[&str], &[FlagSpec], &str)] = &[
    (
        &["curl"],
        &[
            spec("-u", Kind::UserPass, true, true),
            spec("--user", Kind::UserPass, false, true),
            spec("-U", Kind::UserPass, true, true),
            spec("--proxy-user", Kind::UserPass, false, true),
        ],
        "AbcCdeEFHKmoPQrtTwxXyYz",
    ),
    (&["sshpass"], &[spec("-p", Kind::Whole, true, true)], "fdP"),
    (
        &[
            "ss-local",
            "ss-server",
            "ss-redir",
            "ss-tunnel",
            "ss-manager",
            "sslocal",
            "ssserver",
        ],
        &[spec("-k", Kind::Whole, true, true)],
        "splmaftcbdn",
    ),
    (
        &["redis-cli", "valkey-cli", "redis-benchmark"],
        &[spec("-a", Kind::Whole, true, true)],
        "hpusrin",
    ),
    (
        &[
            "mysql",
            "mariadb",
            "mysqldump",
            "mariadb-dump",
            "mysqladmin",
            "mysqlcheck",
            "mysqlimport",
        ],
        &[spec("-p", Kind::Whole, true, false)],
        "huPSeDt",
    ),
    (
        &["xmrig", "minerd", "cpuminer", "cpuminer-opt"],
        &[
            spec("-p", Kind::Whole, true, true),
            spec("-O", Kind::UserPass, true, true),
        ],
        "oautcrRlx",
    ),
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

/// `Authorization:` / `Proxy-Authorization:` anywhere in an argument; everything after it is the value.
fn authorization_header() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)((?:proxy-)?authorization\s*[:=]\s*)(.*)$").expect("authorization regex")
    })
}

/// `Name: value` as a whole argument (an HTTP header passed to `-H`).
fn header_pair() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?s)^(\s*(?:-H\s*)?[A-Za-z][A-Za-z0-9_-]*\s*:\s*)(.*)$").expect("header regex")
    })
}

fn bearer_value() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\b((?:bearer|basic)\s+)\S+").expect("bearer regex"))
}

/// `scheme://userinfo@`: the userinfo runs to the last `@` before any `?` / `#` (passwords may contain `/`).
fn url_userinfo() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"([A-Za-z][A-Za-z0-9+.-]*://)([^\s?#]*)@").expect("userinfo regex")
    })
}

fn query_param() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(^|[?&;])([^=&;#\s?]+)=([^&;#\s]*)").expect("query regex"))
}

/// True when a parameter / flag / header name denotes a secret value.
fn sensitive_name(name: &str) -> bool {
    let lower = name
        .trim()
        .trim_start_matches('-')
        .trim_end_matches(':')
        .to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    let tokens: Vec<&str> = lower
        .split(['-', '_', '.'])
        .filter(|t| !t.is_empty())
        .collect();
    if tokens
        .last()
        .is_some_and(|t| NON_SECRET_SUFFIXES.contains(t) && tokens.len() > 1)
    {
        return false;
    }
    if tokens.iter().any(|t| SENSITIVE_TOKENS.contains(t)) {
        return true;
    }
    let joined: String = tokens.concat();
    SENSITIVE_SUBSTRINGS.iter().any(|k| joined.contains(k))
}

fn redact_userinfo(arg: &str) -> String {
    url_userinfo()
        .replace_all(arg, |caps: &regex::Captures| {
            let info = &caps[2];
            match info.split_once(':') {
                Some((user, _)) if !user.contains('/') => {
                    format!("{}{user}:{REDACTED}@", &caps[1])
                }
                _ => caps[0].to_string(),
            }
        })
        .into_owned()
}

fn redact_query(arg: &str) -> String {
    query_param()
        .replace_all(arg, |caps: &regex::Captures| {
            if sensitive_name(&caps[2]) {
                format!("{}{}={REDACTED}", &caps[1], &caps[2])
            } else {
                caps[0].to_string()
            }
        })
        .into_owned()
}

pub(crate) fn redact_one(arg: &str) -> String {
    if let Some(caps) = authorization_header().captures(arg) {
        return format!("{}{REDACTED}", &arg[..caps.get(2).map_or(0, |m| m.start())]);
    }
    if let Some(caps) = header_pair().captures(arg) {
        let name = caps[1]
            .trim()
            .trim_start_matches("-H")
            .trim()
            .trim_end_matches(':');
        if !caps[2].starts_with("//") && sensitive_name(name) {
            return format!("{}{REDACTED}", &caps[1]);
        }
    }
    let mut out = bearer_value()
        .replace_all(arg, format!("${{1}}{REDACTED}"))
        .into_owned();
    if let Some((key, _value)) = out.split_once('=') {
        if !key.contains(['/', '?', '&']) && sensitive_name(key) {
            return format!("{key}={REDACTED}");
        }
    }
    out = redact_query(&redact_userinfo(&out));
    if secret_formats().is_match(&out) {
        return REDACTED.to_string();
    }
    out
}

fn basename(arg: &str) -> &str {
    arg.rsplit('/').next().unwrap_or(arg)
}

/// Credential flags (and the other value-taking short flags) of the tool named by one of the first
/// arguments (`sudo curl …`, `env X=1 sshpass …`).
fn tool_flags(args: &[String]) -> (Vec<&'static FlagSpec>, String) {
    let mut out = Vec::new();
    let mut value_flags = String::new();
    for arg in args.iter().take(4) {
        let name = basename(arg);
        for (names, flags, values) in CREDENTIAL_TOOLS {
            if names.contains(&name) {
                out.extend(flags.iter());
                value_flags.push_str(values);
            }
        }
    }
    (out, value_flags)
}

fn redact_by_kind(value: &str, kind: Kind) -> String {
    match (kind, value.split_once(':')) {
        (Kind::UserPass, Some((user, _))) => format!("{user}:{REDACTED}"),
        (Kind::UserPass, None) => value.to_string(),
        (Kind::Whole, _) => REDACTED.to_string(),
    }
}

/// `--verbose`, `--no-color=1`: a long option, not a value. Anything else after a secret-taking flag is the value.
fn looks_like_long_flag(arg: &str) -> bool {
    let body = arg.strip_prefix("--").unwrap_or("");
    body.starts_with(|c: char| c.is_ascii_alphabetic())
        && body.split('=').next().is_some_and(|n| {
            n.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

enum Pending {
    Kind(Kind),
    /// A bare sensitive flag: the next argument is the value unless it is itself a long option.
    Generic,
}

/// Applies a tool's flag spec to `arg`. `Some(replacement, pending)` when the argument is that flag.
fn apply_tool_flag(arg: &str, flags: &[&FlagSpec]) -> Option<(String, Option<Pending>)> {
    for f in flags {
        if arg == f.flag {
            return Some((arg.to_string(), f.separate.then_some(Pending::Kind(f.kind))));
        }
        if let Some(value) = arg.strip_prefix(f.flag) {
            let long = f.flag.starts_with("--");
            if long {
                if let Some(value) = value.strip_prefix('=') {
                    return Some((
                        format!("{}={}", f.flag, redact_by_kind(value, f.kind)),
                        None,
                    ));
                }
            } else if f.attached && !value.is_empty() {
                let (glue, value) = match value.strip_prefix('=') {
                    Some(v) => ("=", v),
                    None => ("", value),
                };
                return Some((
                    format!("{}{glue}{}", f.flag, redact_by_kind(value, f.kind)),
                    None,
                ));
            }
        }
    }
    None
}

/// A short-option cluster (`-sSu user:pw`, `-sSuuser:pw`, `-Bpsecret`): the first character that is one
/// of the tool's credential flags takes the rest of the cluster as its value, or the next argument if the
/// cluster ends there (getopt). Characters before it are not interpreted, so a non-credential option
/// that takes a value (`-hpool`) can be over-redacted; that is accepted. Clusters led by the credential
/// flag itself (`-uuser`) are handled by `apply_tool_flag`. Other flags are left untouched.
fn apply_cluster(
    arg: &str,
    flags: &[&FlagSpec],
    value_flags: &str,
) -> Option<(String, Option<Pending>)> {
    let body = arg.strip_prefix('-')?;
    if body.len() < 2 || body.starts_with('-') {
        return None;
    }
    for (i, c) in body.char_indices() {
        if !c.is_ascii_alphanumeric() {
            return None;
        }
        let Some(f) = flags.iter().find(|f| {
            f.flag.len() == 2 && !f.flag.starts_with("--") && f.flag[1..] == *c.to_string()
        }) else {
            if value_flags.contains(c) {
                return None; // the rest of the cluster is that flag's value, not more flags
            }
            continue;
        };
        if i == 0 {
            return None;
        }
        let head = &arg[..i + 2];
        let rest = &body[i + 1..];
        if rest.is_empty() {
            return Some((arg.to_string(), f.separate.then_some(Pending::Kind(f.kind))));
        }
        if !f.attached {
            return None;
        }
        let (glue, value) = match rest.strip_prefix('=') {
            Some(v) => ("=", v),
            None => ("", rest),
        };
        return Some((
            format!("{head}{glue}{}", redact_by_kind(value, f.kind)),
            None,
        ));
    }
    None
}

/// Redacts secrets in an argument vector (without capping).
pub fn redact_argv(args: &[String]) -> Vec<String> {
    redact_argv_depth(args, 0)
}

/// `depth` counts nested shell `-c` scripts.
pub(crate) fn redact_argv_depth(args: &[String], depth: usize) -> Vec<String> {
    if depth <= 4 {
        if let Some(start) = crate::redact_shell::ssh_remote_start(args) {
            let mut out = redact_plain(&args[..start], depth);
            out.extend(crate::redact_shell::redact_remote(&args[start..], depth));
            return out;
        }
    }
    redact_plain(args, depth)
}

fn redact_plain(args: &[String], depth: usize) -> Vec<String> {
    let (flags, value_flags) = tool_flags(args);
    let mut shell = false;
    let mut out = Vec::with_capacity(args.len());
    let mut pending: Option<Pending> = None;
    let mut script_next = false;
    for arg in args {
        if script_next {
            out.push(if arg == "--" {
                arg.clone() // `bash -c -- 'script'`: the script is still to come
            } else {
                script_next = false;
                crate::redact_shell::redact_script(arg, depth + 1)
            });
            continue;
        }
        shell |= crate::redact_shell::is_shell(arg);
        if shell {
            if crate::redact_shell::is_command_flag(arg) {
                out.push(arg.clone());
                script_next = true;
                continue;
            }
            if let Some(script) = arg.strip_prefix("--command=") {
                out.push(format!(
                    "--command={}",
                    crate::redact_shell::redact_script(script, depth + 1)
                ));
                continue;
            }
        }
        match pending.take() {
            Some(Pending::Kind(kind)) => {
                out.push(redact_by_kind(arg, kind));
                continue;
            }
            Some(Pending::Generic) if !looks_like_long_flag(arg) => {
                out.push(REDACTED.to_string());
                continue;
            }
            _ => {}
        }
        if let Some((text, next)) =
            apply_tool_flag(arg, &flags).or_else(|| apply_cluster(arg, &flags, &value_flags))
        {
            out.push(text);
            pending = next;
            continue;
        }
        let plain =
            !arg.contains(char::is_whitespace) && !arg.trim_end_matches(':').contains([':', '=']);
        let bare = plain && (arg.starts_with('-') || arg.ends_with(':'));
        if bare && sensitive_name(arg) {
            pending = Some(Pending::Generic);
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
            "--pass",
            "--no-color",
        ]));
        assert_eq!(
            out,
            [
                "tool",
                "--auth-key",
                REDACTED,
                "--verbose",
                "--password",
                REDACTED,
                "--pass",
                "--no-color"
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
        assert_eq!(out[8], format!("Authorization: {REDACTED}"));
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

    /// Every case the review reported, plus variants. The secret must not survive in any form.
    #[test]
    fn reviewed_leaks_are_closed() {
        let cases: &[(&[&str], &str)] = &[
            (
                &[
                    "curl",
                    "-H",
                    "Authorization: Basic dXNlcjpodW50ZXIyMjI=",
                    "https://h",
                ],
                "dXNlcjpodW50ZXIyMjI",
            ),
            (
                &[
                    "curl",
                    "-H",
                    "Authorization: Bearer s3cretOpaqueTok3n",
                    "https://h",
                ],
                "s3cretOpaqueTok3n",
            ),
            (
                &["curl", "-HAuthorization: Bearer s3cretOpaqueTok3n"],
                "s3cretOpaqueTok3n",
            ),
            (
                &["curl", "--header=Proxy-Authorization: Basic abcdEFGH=="],
                "abcdEFGH",
            ),
            (&["curl", "-H", "X-Api-Key: s3cr3tk3y"], "s3cr3tk3y"),
            (&["curl", "-H", "Cookie: sid=s3cr3tk3y"], "s3cr3tk3y"),
            (&["curl", "-u", "bob:hunter2", "https://h"], "hunter2"),
            (&["curl", "-ubob:hunter2"], "hunter2"),
            (&["curl", "--user=bob:hunter2"], "hunter2"),
            (&["sudo", "curl", "--proxy-user", "bob:hunter2"], "hunter2"),
            (&["sshpass", "-p", "hunter2", "ssh", "h"], "hunter2"),
            (&["sshpass", "-phunter2", "ssh", "h"], "hunter2"),
            (
                &["/usr/bin/ss-local", "-s", "1.2.3.4", "-k", "hunter2"],
                "hunter2",
            ),
            (&["redis-cli", "-a", "hunter2"], "hunter2"),
            (&["mysql", "-uroot", "-phunter2"], "hunter2"),
            (&["npc", "-server=1.2.3.4:8024", "-vkey=hunter2"], "hunter2"),
            (&["app", "--pass", "hunter2"], "hunter2"),
            (&["app", "--passphrase=hunter2"], "hunter2"),
            (&["app", "--private-key=hunter2"], "hunter2"),
            (&["app", "--access-key=hunter2"], "hunter2"),
            (&["app", "--Access_Key", "hunter2"], "hunter2"),
            (&["app", "--secretAccessKey=hunter2"], "hunter2"),
            (&["app", "--client-secret=hunter2"], "hunter2"),
            (&["app", "--key=hunter2"], "hunter2"),
            (&["app", "--credentials=hunter2"], "hunter2"),
            (&["wget", "https://h/x?a=1&token=hunter2"], "hunter2"),
            (&["wget", "https://h/y?key=hunter2"], "hunter2"),
            (&["wget", "https://h/y?a=1&API_KEY=hunter2&b=2"], "hunter2"),
            (&["psql", "postgres://bob:hun/ter2@db/x"], "ter2"),
            (&["psql", "postgres://bob:hunter2@db/x"], "hunter2"),
            (&["app", "--url=redis://:hunter2@h:6379/0"], "hunter2"),
            (&["app", "--password", "-hunter2"], "hunter2"),
            (&["app", "--password=-hunter2"], "hunter2"),
            (&["bash", "-c", "x"], "never-present"),
        ];
        for (argv, secret) in cases {
            let out = redact_argv(&v(argv));
            let joined = out.join(" ");
            assert!(!joined.contains(secret), "{argv:?} leaked: {out:?}");
            assert_eq!(out.len(), argv.len());
        }
    }

    #[test]
    fn redaction_keeps_what_is_not_secret() {
        let out = redact_argv(&v(&[
            "curl",
            "-u",
            "bob:hunter2",
            "-H",
            "Content-Type: application/json",
            "https://h/x?a=1&token=t&b=2",
            "--key-file=/etc/key.pem",
            "--passive",
            "mysql",
        ]));
        assert_eq!(out[1], "-u");
        assert_eq!(out[2], format!("bob:{REDACTED}"));
        assert_eq!(out[4], "Content-Type: application/json");
        assert_eq!(out[5], format!("https://h/x?a=1&token={REDACTED}&b=2"));
        assert_eq!(out[6], "--key-file=/etc/key.pem");
        assert_eq!(out[7], "--passive");
        assert_eq!(
            redact_argv(&v(&["mysql", "-p", "dbname"])),
            ["mysql", "-p", "dbname"]
        );
        assert_eq!(
            redact_argv(&v(&["curl", "-u", "bob"])),
            ["curl", "-u", "bob"]
        );
        assert_eq!(
            redact_argv(&v(&["x", "Authorization: Bearer abc"]))[1],
            format!("Authorization: {REDACTED}")
        );
    }
}
