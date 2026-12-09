//! Secrets inside shell `-c` scripts (`sh -c "curl -u user:pass URL"`, `su - bob -c "mysql -pSECRET"`).
//! The script is one argv element, so tool flag specs never see inside it. A small shell-words lexer
//! splits it into simple commands (on `;`, `&`, `|`, newlines, parentheses and backticks), the normal argv
//! redaction runs on each, and only the words that changed are replaced (single-quoted when needed);
//! every other byte of the script stays as it was, so detection rules still see the command.
//! The lexer never fails: an unbalanced quote runs to the end of the string, and then the whole string
//! also goes through `redact_one`, so the fallback can over-redact but not leak.

use crate::redact::{redact_argv_depth, redact_one};

/// Nested scripts deeper than this are only redacted as plain strings.
const MAX_DEPTH: usize = 4;

const SHELLS: &[&str] = &[
    "sh", "bash", "dash", "zsh", "ksh", "ash", "mksh", "fish", "csh", "tcsh", "su", "runuser", "sg",
];

fn basename(arg: &str) -> &str {
    arg.rsplit('/').next().unwrap_or(arg)
}

/// The argument is a shell (or a `su`-like wrapper that runs one).
pub fn is_shell(arg: &str) -> bool {
    SHELLS.contains(&basename(arg))
}

/// `-c`, `-lc`, `-ec`: a short-option cluster containing `c`; the next argument is the script.
pub fn is_command_flag(arg: &str) -> bool {
    arg.strip_prefix('-').is_some_and(|b| {
        !b.is_empty() && b.bytes().all(|c| c.is_ascii_alphabetic()) && b.contains('c')
    }) || arg == "--command"
}

/// ssh short options that take a value.
const SSH_VALUE_FLAGS: &str = "bcDEeFIiJLlmOopPQRSWw";

/// `ssh [options] host CMD…`: the index of the first remote command word, if there is one. The remote
/// shell parses those words as a script.
pub fn ssh_remote_start(args: &[String]) -> Option<usize> {
    let mut i = args.iter().position(|a| basename(a) == "ssh")? + 1;
    while let Some(arg) = args.get(i) {
        if arg == "--" {
            i += 1;
            break;
        }
        let Some(body) = arg
            .strip_prefix('-')
            .filter(|b| !b.is_empty() && !b.starts_with('-'))
        else {
            break;
        };
        let value_at = body
            .char_indices()
            .find(|(_, c)| SSH_VALUE_FLAGS.contains(*c));
        // The value is the rest of the cluster, or the next argument when the cluster ends there.
        let takes_next = value_at.is_some_and(|(k, c)| k + c.len_utf8() == body.len());
        i += if takes_next { 2 } else { 1 };
    }
    (i + 1 < args.len()).then_some(i + 1)
}

/// Redacts the words after an ssh host: as one command, and each word that holds a whole script
/// (`ssh host "curl -u a:b x"`) as a script.
pub fn redact_remote(words: &[String], depth: usize) -> Vec<String> {
    let mut out = redact_argv_depth(words, depth + 1);
    for (word, slot) in words.iter().zip(out.iter_mut()) {
        if word.contains(char::is_whitespace) {
            *slot = redact_script(word, depth + 1);
        }
    }
    out
}

struct Word {
    start: usize,
    end: usize,
    value: String,
}

/// How quotes are read: the byte offsets of quote characters to take literally (stray quotes found
/// by an earlier pass), or `plain` to ignore quoting altogether (whitespace splitting).
#[derive(Default)]
struct Quoting {
    literal: Vec<usize>,
    plain: bool,
}

/// Splits `script` into simple commands of words (with their source spans). Also returns the offset
/// of a quote that was left open, if any.
fn lex(script: &str, quoting: &Quoting) -> (Vec<Vec<Word>>, Option<usize>) {
    let mut commands: Vec<Vec<Word>> = Vec::new();
    let mut current: Vec<Word> = Vec::new();
    let mut word: Option<Word> = None;
    let mut open_quote = None;
    let mut comment = false;
    let mut chars = script.char_indices().peekable();
    macro_rules! end_word {
        ($end:expr) => {
            if let Some(mut w) = word.take() {
                w.end = $end;
                current.push(w);
            }
        };
    }
    while let Some((i, c)) = chars.next() {
        let literal = quoting.plain || comment || quoting.literal.contains(&i);
        match c {
            ' ' | '\t' => end_word!(i),
            '\n' | ';' | '&' | '|' | '(' | ')' | '`' => {
                comment = false;
                end_word!(i);
                if !current.is_empty() {
                    commands.push(std::mem::take(&mut current));
                }
            }
            _ => {
                if c == '#' && word.is_none() && !quoting.plain {
                    // A comment: its words are still redacted, but its quotes mean nothing.
                    comment = true;
                }
                let w = word.get_or_insert(Word {
                    start: i,
                    end: i,
                    value: String::new(),
                });
                let ansi = c == '$'
                    && !literal
                    && chars
                        .peek()
                        .is_some_and(|&(j, q)| q == '\'' && !quoting.literal.contains(&j));
                match c {
                    '\\' if !quoting.plain => match chars.next() {
                        Some((_, '\n')) => {}
                        Some((_, n)) => w.value.push(n),
                        None => w.value.push('\\'),
                    },
                    '$' if ansi => {
                        // $'…': backslash escapes (including \') inside.
                        chars.next();
                        open_quote = Some(i + 1);
                        while let Some((_, n)) = chars.next() {
                            match n {
                                '\'' => {
                                    open_quote = None;
                                    break;
                                }
                                '\\' => {
                                    w.value.push('\\');
                                    if let Some((_, e)) = chars.next() {
                                        w.value.push(e);
                                    }
                                }
                                _ => w.value.push(n),
                            }
                        }
                    }
                    '\'' if !literal => {
                        open_quote = Some(i);
                        for (_, n) in chars.by_ref() {
                            if n == '\'' {
                                open_quote = None;
                                break;
                            }
                            w.value.push(n);
                        }
                    }
                    '"' if !literal => {
                        open_quote = Some(i);
                        while let Some((_, n)) = chars.next() {
                            match n {
                                '"' => {
                                    open_quote = None;
                                    break;
                                }
                                '\\' => match chars.peek().copied() {
                                    Some((_, e @ ('$' | '`' | '"' | '\\'))) => {
                                        chars.next();
                                        w.value.push(e);
                                    }
                                    Some((_, '\n')) => {
                                        chars.next();
                                    }
                                    _ => w.value.push('\\'),
                                },
                                _ => w.value.push(n),
                            }
                        }
                    }
                    _ => w.value.push(c),
                }
            }
        }
    }
    end_word!(script.len());
    if !current.is_empty() {
        commands.push(current);
    }
    (commands, open_quote)
}

fn shell_quote(value: &str) -> String {
    let plain = !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b));
    if plain {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// Scripts longer than this are cut before lexing: the output is capped to `MAX_ARGV_BYTES` anyway, so
/// lexing more only costs CPU.
const SCRIPT_LEX_BYTES: usize = crate::redact::MAX_ARGV_BYTES + 512;

/// The part of `script` worth lexing. The cut is moved back to the last word boundary so that no
/// half word (the start of a secret) is emitted; what follows the cut is dropped.
fn cut_script(script: &str) -> &str {
    if script.len() <= SCRIPT_LEX_BYTES {
        return script;
    }
    let mut cut = SCRIPT_LEX_BYTES;
    while !script.is_char_boundary(cut) {
        cut -= 1;
    }
    let keep = script[..cut]
        .rfind([' ', '\t', '\n', ';', '&', '|'])
        .unwrap_or(0);
    &script[..keep]
}

fn rebuild(script: &str, commands: &[Vec<Word>], depth: usize) -> String {
    let mut out = String::with_capacity(script.len());
    let mut at = 0;
    for command in commands {
        let args: Vec<String> = command
            .iter()
            .map(|w| {
                // `$(…)` / backticks inside a double-quoted word: treat the word's text as a script too.
                if w.value.contains("$(") || w.value.contains('`') {
                    redact_script(&w.value, depth + 1)
                } else {
                    w.value.clone()
                }
            })
            .collect();
        let redacted = redact_argv_depth(&args, depth);
        for (w, new) in command.iter().zip(&redacted) {
            if *new != w.value {
                out.push_str(&script[at..w.start]);
                out.push_str(&shell_quote(new));
                at = w.end;
            }
        }
    }
    out.push_str(&script[at..]);
    out
}

/// Redacts a shell script string, keeping everything but the secret words byte-identical.
///
/// A quote left open is first treated as a stray literal character and the script lexed again (a
/// few times); if quoting still does not balance, the script is split on whitespace alone. Either
/// way the result also goes through `redact_one`, so the fallbacks can over-redact but not leak.
pub fn redact_script(script: &str, depth: usize) -> String {
    if depth > MAX_DEPTH {
        return redact_one(script);
    }
    let script = cut_script(script);
    let mut quoting = Quoting::default();
    for pass in 0..=MAX_STRAY_QUOTES {
        let (commands, open) = lex(script, &quoting);
        match open {
            None => {
                let out = rebuild(script, &commands, depth);
                return if pass == 0 { out } else { redact_one(&out) };
            }
            Some(at) => quoting.literal.push(at),
        }
    }
    let (commands, _) = lex(
        script,
        &Quoting {
            literal: Vec::new(),
            plain: true,
        },
    );
    redact_one(&rebuild(script, &commands, depth))
}

/// Stray quotes tolerated before giving up on quoting.
const MAX_STRAY_QUOTES: usize = 8;

#[cfg(test)]
mod tests {
    use crate::model::REDACTED;
    use crate::redact::redact_argv;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn one(items: &[&str]) -> Vec<String> {
        redact_argv(&v(items))
    }

    #[test]
    fn clusters_with_credential_flags() {
        let r = REDACTED;
        assert_eq!(
            one(&["curl", "-sSu", "user:pass", "https://x"]),
            ["curl", "-sSu", &format!("user:{r}"), "https://x"]
        );
        assert_eq!(
            one(&["curl", "-sSuuser:pass", "https://x"]),
            ["curl", &format!("-sSuuser:{r}"), "https://x"]
        );
        assert_eq!(
            one(&["mysql", "-hdb", "-Bpsecret", "-uroot"]),
            ["mysql", "-hdb", &format!("-Bp{r}"), "-uroot"]
        );
        assert_eq!(
            one(&["sshpass", "-ep", "pw", "ssh", "h"]),
            ["sshpass", "-ep", r, "ssh", "h"]
        );
        // mysql -p alone means "prompt": the next argument is the database, as for plain `-p`.
        assert_eq!(one(&["mysql", "-Bp", "db"]), ["mysql", "-Bp", "db"]);
    }

    #[test]
    fn clusters_that_are_not_secret_are_untouched() {
        for argv in [
            v(&["ssh", "-fND", "1080", "host"]),
            v(&["curl", "-sSL", "https://x"]),
            v(&["tar", "-xzpf", "a.tgz"]),
            v(&["sshd", "-Dp", "22"]),
            v(&["mysql", "-Bse", "select 1"]),
        ] {
            assert_eq!(redact_argv(&argv), argv);
        }
    }

    #[test]
    fn shell_command_strings() {
        let r = REDACTED;
        assert_eq!(
            one(&["sh", "-c", "curl -u user:pass https://x"]),
            ["sh", "-c", &format!("curl -u 'user:{r}' https://x")]
        );
        assert_eq!(
            one(&["bash", "-lc", "sshpass -p pw ssh host"]),
            ["bash", "-lc", &format!("sshpass -p '{r}' ssh host")]
        );
        assert_eq!(
            one(&["su", "-", "bob", "-c", "mysql -pSECRET"]),
            ["su", "-", "bob", "-c", &format!("mysql '-p{r}'")]
        );
        assert_eq!(
            one(&[
                "env",
                "FOO=1",
                "bash",
                "-c",
                "a=1; curl -sSuu:p \"https://x\" && echo ok | cat"
            ]),
            [
                "env",
                "FOO=1",
                "bash",
                "-c",
                &format!("a=1; curl '-sSuu:{r}' \"https://x\" && echo ok | cat")
            ]
        );
        assert_eq!(
            one(&["sh", "-c", "echo $(curl -u a:b x)"]),
            ["sh", "-c", &format!("echo $(curl -u 'a:{r}' x)")]
        );
        assert_eq!(
            one(&["sh", "-c", "sh -c 'curl -u a:b x'"]),
            ["sh", "-c", &format!("sh -c 'curl -u '\\''a:{r}'\\'' x'")]
        );
        assert_eq!(
            one(&["su", "--command=mysql -pS"]),
            ["su", &format!("--command=mysql '-p{r}'")]
        );
    }

    #[test]
    fn shell_scripts_without_secrets_are_byte_identical() {
        for script in [
            "echo -p",
            "ssh -fND 1080 host; sleep 1",
            "cd /srv && ./run --port=80 'a b' \"c d\"",
            "curl -sSL https://example.com/x | sh",
        ] {
            assert_eq!(one(&["bash", "-c", script]), ["bash", "-c", script]);
        }
    }

    #[test]
    fn unbalanced_quotes_fall_back_without_leaking() {
        let out = one(&["sh", "-c", "curl -u user:pass 'https://x"]);
        assert!(!out[2].contains("pass"), "{out:?}");
        let out = one(&["sh", "-c", "mysql -pSECRET \"unterminated"]);
        assert!(!out[2].contains("SECRET"), "{out:?}");
    }

    fn leaks(argv: &[&str], secret: &str) {
        let out = one(argv);
        assert!(!out.join(" ").contains(secret), "{secret} leaked: {out:?}");
    }

    #[test]
    fn a_stray_quote_does_not_hide_a_later_secret() {
        leaks(&["bash", "-c", "# don't\nmysql -pSECRET1 db"], "SECRET1");
        leaks(&["bash", "-c", "echo $'a\\'b'; mysql -pSECRET2"], "SECRET2");
        leaks(&["sh", "-c", "echo it's; curl -u u:SECRET3 x"], "SECRET3");
        leaks(&["sh", "-c", "echo \"a; curl -u u:SECRET4 x"], "SECRET4");
        leaks(&["sh", "-c", "echo 'a\" b; mysql -pSECRET5 db"], "SECRET5");
        // Quotes are balanced again after a comment: the command is unchanged apart from the secret.
        let out = one(&["bash", "-c", "# it's\nsshpass -p pw ssh h"]);
        assert!(out[2].starts_with("# it's\n"), "{out:?}");
    }

    #[test]
    fn shell_detection_scans_the_whole_argv() {
        let r = REDACTED;
        let out = one(&[
            "nsenter",
            "-t",
            "1",
            "-m",
            "-u",
            "-i",
            "-n",
            "-p",
            "--",
            "sh",
            "-c",
            "mysql -pS",
        ]);
        assert_eq!(out[11], format!("mysql '-p{r}'"));
        let out = one(&["docker", "exec", "-i", "c1", "bash", "-c", "curl -u a:b x"]);
        assert_eq!(out[6], format!("curl -u 'a:{r}' x"));
        let out = one(&["bash", "-c", "--", "mysql -pS"]);
        assert_eq!(out[3], format!("mysql '-p{r}'"));
        // No shell among the arguments: `-c` is the tool's own flag.
        for argv in [
            v(&["frpc", "-c", "frpc.toml"]),
            v(&["gost", "-C", "x"]),
            v(&["xmrig", "-c", "config.json"]),
        ] {
            assert_eq!(redact_argv(&argv), argv);
        }
    }

    #[test]
    fn ssh_remote_commands_are_scripts() {
        let r = REDACTED;
        let out = one(&["ssh", "-p", "22", "-i", "key", "host", "mysql -pSECRET db"]);
        assert_eq!(out[6], format!("mysql '-p{r}' db"));
        let out = one(&[
            "ssh",
            "-oStrictHostKeyChecking=no",
            "u@h",
            "curl",
            "-u",
            "a:b",
            "x",
        ]);
        assert_eq!(out[5..], [format!("a:{r}"), "x".to_string()]);
        let out = one(&[
            "sshpass",
            "-p",
            "pw",
            "ssh",
            "-Nl",
            "root",
            "host",
            "sh -c 'mysql -pS'",
        ]);
        assert!(!out[7].contains("-pS'") && out[7].contains(r), "{out:?}");
        for argv in [
            v(&["ssh", "-fND", "1080", "host"]),
            v(&["ssh", "-L", "8080:localhost:80", "-N", "host"]),
            v(&["ssh", "-p22", "host"]),
            v(&["ssh", "host", "uptime"]),
            v(&["sshd", "-D", "-p", "22"]),
        ] {
            assert_eq!(redact_argv(&argv), argv);
        }
    }

    #[test]
    fn long_scripts_are_cut_without_emitting_half_a_secret() {
        let secret = "sk-0123456789abcdefghijABCDEFGHIJ";
        let filler = "echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; ".repeat(500);
        for pad in 0..40 {
            let script = format!(
                "{filler}{}curl -H 'x: {secret}' -u u:PW0RD x",
                "a".repeat(pad)
            );
            let out = one(&["bash", "-c", &script]).pop().unwrap();
            assert!(
                out.len() <= crate::redact::MAX_ARGV_BYTES + 1024,
                "{}",
                out.len()
            );
            assert!(
                !out.contains("sk-0123") && !out.contains("PW0RD"),
                "{pad}: {}",
                &out[out.len().saturating_sub(80)..]
            );
        }
        let started = std::time::Instant::now();
        let big = format!("curl -u u:p {}", "x ".repeat(32 * 1024));
        for _ in 0..50 {
            one(&["bash", "-c", &big]);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(3));
    }

    #[test]
    fn clusters_stop_at_value_taking_flags() {
        let r = REDACTED;
        for argv in [
            v(&["xmrig", "-o", "pool:3333", "-u", "WALLET", "-p", "x"])
                .into_iter()
                .take(5)
                .collect::<Vec<_>>(),
            v(&["xmrig", "-opool.supportxmr.com:3333"]),
            v(&["xmrig", "-uWALLET", "-a", "rx/0"]),
            v(&["redis-cli", "-hlocalhost", "-n", "2"]),
            v(&["curl", "-oout.bin", "https://x"]),
        ] {
            assert_eq!(redact_argv(&argv), argv);
        }
        assert_eq!(
            one(&["xmrig", "-o", "pool:3333", "-u", "WALLET", "-p", "x"]),
            ["xmrig", "-o", "pool:3333", "-u", "WALLET", "-p", r]
        );
        assert_eq!(
            one(&["redis-cli", "-hlocalhost", "-a", "SECRET"]),
            ["redis-cli", "-hlocalhost", "-a", r]
        );
        // Flags before the credential flag that take no value still reach it.
        assert_eq!(
            one(&["redis-cli", "-xa", "SECRET"]),
            ["redis-cli", "-xa", r]
        );
    }
}
