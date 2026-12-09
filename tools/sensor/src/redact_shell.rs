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

/// A shell (or `su`-like wrapper that runs one) is among the first arguments.
pub fn shell_context(args: &[String]) -> bool {
    args.iter().take(8).any(|a| SHELLS.contains(&basename(a)))
}

/// `-c`, `-lc`, `-ec`: a short-option cluster containing `c`; the next argument is the script.
pub fn is_command_flag(arg: &str) -> bool {
    arg.strip_prefix('-').is_some_and(|b| {
        !b.is_empty() && b.bytes().all(|c| c.is_ascii_alphabetic()) && b.contains('c')
    }) || arg == "--command"
}

struct Word {
    start: usize,
    end: usize,
    value: String,
}

/// Splits `script` into simple commands of words (with their source spans). Returns whether a quote
/// was left open.
fn lex(script: &str) -> (Vec<Vec<Word>>, bool) {
    let mut commands: Vec<Vec<Word>> = Vec::new();
    let mut current: Vec<Word> = Vec::new();
    let mut word: Option<Word> = None;
    let mut open_quote = false;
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
        match c {
            ' ' | '\t' => end_word!(i),
            '\n' | ';' | '&' | '|' | '(' | ')' | '`' => {
                end_word!(i);
                if !current.is_empty() {
                    commands.push(std::mem::take(&mut current));
                }
            }
            _ => {
                let w = word.get_or_insert(Word {
                    start: i,
                    end: i,
                    value: String::new(),
                });
                match c {
                    '\\' => match chars.next() {
                        Some((_, '\n')) => {}
                        Some((_, n)) => w.value.push(n),
                        None => w.value.push('\\'),
                    },
                    '\'' => {
                        open_quote = true;
                        for (_, n) in chars.by_ref() {
                            if n == '\'' {
                                open_quote = false;
                                break;
                            }
                            w.value.push(n);
                        }
                    }
                    '"' => {
                        open_quote = true;
                        while let Some((_, n)) = chars.next() {
                            match n {
                                '"' => {
                                    open_quote = false;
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

/// Redacts a shell script string, keeping everything but the secret words byte-identical.
pub fn redact_script(script: &str, depth: usize) -> String {
    if depth > MAX_DEPTH {
        return redact_one(script);
    }
    let (commands, open_quote) = lex(script);
    let mut out = String::with_capacity(script.len());
    let mut at = 0;
    for command in &commands {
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
    if open_quote {
        return redact_one(&out);
    }
    out
}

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
}
