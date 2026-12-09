//! `fetch`: re-read requested executables through /proc/<pid>/exe and emit a tar with one entry per requested sha256 (verified by the consumer; see `errors.json`).

use crate::model::ArtifactRequest;
use crate::parse::parse_stat;
use crate::probe::Progress;
use crate::process::hex;
use crate::util::read_string_capped;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;

pub const DEFAULT_MAX_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_REQUESTS: usize = 1024;
pub const MAX_REQUEST_BYTES: u64 = 1024 * 1024;

#[derive(Serialize)]
struct FetchError {
    sha256: String,
    message: String,
}

/// Size of the pieces an executable is read, hashed and written in (the most memory one read holds).
pub const CHUNK_BYTES: usize = 256 * 1024;

/// An executable opened for streaming: the process is still the requested one and `size` (fstat) is
/// within the cap.
pub struct OpenExe {
    pub file: File,
    pub size: u64,
}

/// Opens `/proc/<pid>/exe` if the process is still the requested one (start ticks) and the file is a
/// regular file within `max_bytes`. May block on a hung file system: callers run it under a deadline.
pub fn open_checked(
    proc_root: &Path,
    req: &ArtifactRequest,
    max_bytes: u64,
) -> Result<OpenExe, String> {
    let dir = proc_root.join(req.pid.to_string());
    let (stat_text, _) = read_string_capped(&dir.join("stat"), 16 * 1024)
        .map_err(|e| format!("pid {}: stat: {e}", req.pid))?;
    let stat =
        parse_stat(&stat_text).ok_or_else(|| format!("pid {}: stat unparseable", req.pid))?;
    if stat.start_ticks.to_string() != req.start_ticks {
        return Err(format!("pid {}: start ticks changed (pid reused)", req.pid));
    }
    let file =
        File::open(dir.join("exe")).map_err(|e| format!("pid {}: open exe: {e}", req.pid))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("pid {}: fstat exe: {e}", req.pid))?;
    if !meta.is_file() {
        return Err(format!("pid {}: exe is not a regular file", req.pid));
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "pid {}: exe is {} bytes, over the {max_bytes} byte cap",
            req.pid,
            meta.len()
        ));
    }
    Ok(OpenExe {
        size: meta.len(),
        file,
    })
}

/// Reads one chunk of at most `left` bytes; `None` at end of file.
fn read_chunk(file: &mut File, left: u64, pid: u32) -> Result<Option<Vec<u8>>, String> {
    let mut buf = vec![0u8; CHUNK_BYTES.min(left as usize)];
    let n = file
        .read(&mut buf)
        .map_err(|e| format!("pid {pid}: read exe: {e}"))?;
    buf.truncate(n);
    Ok((n > 0).then_some(buf))
}

/// Streams the first `size` bytes of `file` to `sink` in chunks (the size seen at fstat; a file growing
/// meanwhile is not followed). `sink` returns false to stop. Stops early when the waiter gave up.
pub fn read_chunks(
    file: &mut File,
    size: u64,
    pid: u32,
    progress: Option<&Progress>,
    mut sink: impl FnMut(Vec<u8>) -> bool,
) -> Result<(), String> {
    let mut left = size;
    while left > 0 {
        if progress.is_some_and(|p| p.abandoned()) {
            return Err(format!("pid {pid}: read abandoned"));
        }
        let Some(chunk) = read_chunk(file, left, pid)? else {
            break;
        };
        left -= chunk.len() as u64;
        if !sink(chunk) {
            break;
        }
    }
    Ok(())
}

/// Where an entry's bytes come from: `size` is what the tar header will say.
pub trait Source {
    fn size(&self) -> u64;
    /// The next chunk; `None` at the end of the data.
    fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String>;
}

struct DirectSource {
    exe: OpenExe,
    left: u64,
    pid: u32,
}

impl Source for DirectSource {
    fn size(&self) -> u64 {
        self.exe.size
    }

    fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        if self.left == 0 {
            return Ok(None);
        }
        let chunk = read_chunk(&mut self.exe.file, self.left, self.pid)?;
        if let Some(c) = &chunk {
            self.left -= c.len() as u64;
        }
        Ok(chunk)
    }
}

/// Presents a `Source` as exactly `size` bytes: what is missing (error, timeout, short file) is zeros,
/// so the tar entry stays valid; the real content is hashed on the way and judged by `finish`.
struct EntryReader {
    src: Box<dyn Source>,
    size: u64,
    pid: u32,
    sent: u64,
    real: u64,
    hasher: Sha256,
    chunk: Vec<u8>,
    pos: usize,
    error: Option<String>,
    ended: bool,
}

impl Read for EntryReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let room = (self.size - self.sent).min(buf.len() as u64) as usize;
            if room == 0 {
                return Ok(0);
            }
            if self.pos < self.chunk.len() {
                let n = room.min(self.chunk.len() - self.pos);
                buf[..n].copy_from_slice(&self.chunk[self.pos..self.pos + n]);
                self.hasher.update(&buf[..n]);
                self.pos += n;
                self.sent += n as u64;
                self.real += n as u64;
                return Ok(n);
            }
            if self.error.is_some() || self.ended {
                buf[..room].fill(0);
                self.sent += room as u64;
                return Ok(room);
            }
            match self.src.next_chunk() {
                Ok(Some(chunk)) => (self.chunk, self.pos) = (chunk, 0),
                Ok(None) => self.ended = true,
                Err(e) => self.error = Some(e),
            }
        }
    }
}

impl EntryReader {
    /// Why the entry is not the requested executable, if it is not.
    fn verdict(self, sha256: &str) -> Result<(), String> {
        if let Some(e) = self.error {
            return Err(e);
        }
        if self.real < self.size {
            return Err(format!(
                "pid {}: exe ended after {} of {} bytes",
                self.pid, self.real, self.size
            ));
        }
        let actual = hex(&self.hasher.finalize());
        if actual != sha256 {
            return Err(format!(
                "pid {}: content hash is {actual}, not the requested one",
                self.pid
            ));
        }
        Ok(())
    }
}

pub fn parse_requests(json: &str) -> Result<Vec<ArtifactRequest>, String> {
    let reqs: Vec<ArtifactRequest> =
        serde_json::from_str(json).map_err(|e| format!("invalid request JSON: {e}"))?;
    if reqs.len() > MAX_REQUESTS {
        return Err(format!(
            "{} requests, over the cap of {MAX_REQUESTS}",
            reqs.len()
        ));
    }
    for r in &reqs {
        let valid = r.sha256.len() == 64
            && r.sha256
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !valid || r.pid == 0 {
            return Err(format!("invalid request for pid {}", r.pid));
        }
    }
    Ok(reqs)
}

fn append<W: Write>(builder: &mut tar::Builder<W>, name: &str, data: &[u8]) -> std::io::Result<()> {
    let mut header = tar::Header::new_gnu();
    header.set_size(data.len() as u64);
    header.set_mode(0o644);
    header.set_mtime(0);
    header.set_entry_type(tar::EntryType::Regular);
    builder.append_data(&mut header, name, data)
}

/// Writes the tar to `out`: one `<sha256>` entry per readable artifact, then `errors.json`.
pub fn run_fetch<W: Write>(
    proc_root: &Path,
    reqs: &[ArtifactRequest],
    max_bytes: u64,
    out: W,
) -> std::io::Result<()> {
    run_fetch_with(reqs, out, u64::MAX, |req| {
        let exe = open_checked(proc_root, req, max_bytes)?;
        Ok(Box::new(DirectSource {
            left: exe.size,
            exe,
            pid: req.pid,
        }) as Box<dyn Source>)
    })
}

/// Like `run_fetch` with the way an item is opened supplied by the caller (the daemon opens and reads
/// under a deadline). Memory is O(chunk): the header carries the size seen when opening, the content is
/// streamed and hashed, and whatever is missing at the end is zero padding. Candidates for one sha256 are
/// tried in order only while nothing has been written for it; once a header is out the entry is final,
/// and a failure (read error, timeout, short file, hash mismatch) lands in `errors.json` for that sha256.
pub fn run_fetch_with<W: Write>(
    reqs: &[ArtifactRequest],
    out: W,
    budget: u64,
    mut open: impl FnMut(&ArtifactRequest) -> Result<Box<dyn Source>, String>,
) -> std::io::Result<()> {
    let mut by_hash: BTreeMap<&str, Vec<&ArtifactRequest>> = BTreeMap::new();
    for r in reqs {
        by_hash.entry(r.sha256.as_str()).or_default().push(r);
    }
    let mut builder = tar::Builder::new(out);
    let mut errors = Vec::new();
    // Tar bytes still available for entries: errors.json and the end blocks are kept back.
    let mut room = budget.saturating_sub(TAR_TAIL_RESERVE);
    for (sha, candidates) in by_hash {
        let mut failures = Vec::new();
        for req in candidates {
            let mut src = match open(req) {
                Ok(src) => src,
                Err(e) => {
                    failures.push(e);
                    continue;
                }
            };
            let size = src.size();
            let needs = entry_bytes(size);
            if needs > room {
                failures.push(format!(
                    "pid {}: over the upload budget (entry needs {needs} bytes, {room} left)",
                    req.pid
                ));
                continue;
            }
            // Nothing is committed to the tar until the first chunk is in: a candidate that opens but
            // cannot be read falls through to the next pid with the same sha256.
            let first = match src.next_chunk() {
                Ok(Some(chunk)) => chunk,
                Ok(None) if size == 0 => Vec::new(),
                Ok(None) => {
                    failures.push(format!(
                        "pid {}: exe ended after 0 of {size} bytes",
                        req.pid
                    ));
                    continue;
                }
                Err(e) => {
                    failures.push(e);
                    continue;
                }
            };
            room -= needs;
            let mut reader = EntryReader {
                src,
                size,
                pid: req.pid,
                sent: 0,
                real: 0,
                hasher: Sha256::new(),
                chunk: first,
                pos: 0,
                error: None,
                ended: false,
            };
            let mut header = tar::Header::new_gnu();
            header.set_size(size);
            header.set_mode(0o644);
            header.set_mtime(0);
            header.set_entry_type(tar::EntryType::Regular);
            builder.append_data(&mut header, sha, &mut reader)?;
            if let Err(e) = reader.verdict(sha) {
                failures.push(e);
            }
            break;
        }
        if !failures.is_empty() {
            errors.push(FetchError {
                sha256: sha.to_string(),
                message: failures.join("; "),
            });
        }
    }
    let json = serde_json::to_vec(&errors).unwrap_or_else(|_| b"[]".to_vec());
    append(&mut builder, "errors.json", &json)?;
    builder.into_inner()?.flush()
}

/// Room kept back for `errors.json` (one header, 64 KiB of body) and the two end-of-archive blocks.
const TAR_TAIL_RESERVE: u64 = 512 + 64 * 1024 + 1024;

/// Tar bytes of an entry: a header block and the content rounded up to whole blocks.
fn entry_bytes(size: u64) -> u64 {
    512 + size.div_ceil(512) * 512
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::artifacts::ARTIFACT_MAX_BYTES;
    use crate::process::hash_deadline;
    use std::time::Duration;

    #[test]
    fn caps_cover_large_executables() {
        const MIB: u64 = 1024 * 1024;
        assert_eq!(DEFAULT_MAX_BYTES, 512 * MIB);
        const { assert!(ARTIFACT_MAX_BYTES > DEFAULT_MAX_BYTES) };
        // A 1 GiB hash (the snapshot cap) gets a deadline well under the 180 s maximum.
        assert_eq!(hash_deadline(1024 * MIB), Duration::from_secs(5 + 128));
        assert_eq!(hash_deadline(10 * 1024 * MIB), Duration::from_secs(180));
    }

    const STAT: &str = "(x) S 1 0 0 0 0 0 0 0 0 0 1 1 0 0 0 0 1 0 777 0";

    fn fixture(name: &str, content: &[u8]) -> (std::path::PathBuf, ArtifactRequest) {
        let root =
            std::env::temp_dir().join(format!("nyabase-fetch-{name}-{}", std::process::id()));
        let dir = root.join("5");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("stat"), format!("5 {STAT}")).unwrap();
        std::fs::write(dir.join("exe"), content).unwrap();
        let req = ArtifactRequest {
            pid: 5,
            start_ticks: "777".into(),
            sha256: hex(&Sha256::digest(content)),
        };
        (root, req)
    }

    fn entries(tar_bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        let mut archive = tar::Archive::new(tar_bytes);
        archive
            .entries()
            .unwrap()
            .map(|e| {
                let mut e = e.unwrap();
                let name = e.path().unwrap().to_string_lossy().into_owned();
                let mut data = Vec::new();
                e.read_to_end(&mut data).unwrap();
                (name, data)
            })
            .collect()
    }

    fn fetch(root: &Path, req: &ArtifactRequest, max: u64) -> Vec<(String, Vec<u8>)> {
        let mut out = Vec::new();
        run_fetch(root, std::slice::from_ref(req), max, &mut out).unwrap();
        entries(&out)
    }

    #[test]
    fn exe_over_the_cap_is_refused_and_one_at_the_cap_is_read() {
        let (root, req) = fixture("cap", &[7u8; 1000]);
        let got = fetch(&root, &req, 1000);
        assert_eq!(got[0], (req.sha256.clone(), vec![7u8; 1000]));
        assert_eq!(got[1].1, b"[]");
        let got = fetch(&root, &req, 999);
        assert_eq!(got.len(), 1);
        let errors = String::from_utf8(got[0].1.clone()).unwrap();
        assert!(errors.contains("over the 999 byte cap"), "{errors}");
    }

    #[test]
    fn content_that_does_not_match_gives_an_error_entry() {
        let (root, mut req) = fixture("mismatch", b"real content");
        let wanted = "b".repeat(64);
        req.sha256 = wanted.clone();
        let got = fetch(&root, &req, DEFAULT_MAX_BYTES);
        // The entry exists (header size, real bytes) under the requested name; errors.json explains.
        assert_eq!(got[0], (wanted.clone(), b"real content".to_vec()));
        let errors = String::from_utf8(got[1].1.clone()).unwrap();
        assert!(
            errors.contains(&wanted) && errors.contains("not the requested one"),
            "{errors}"
        );
    }

    /// Serves `chunks`, then ends or fails; claims `size` in the header.
    struct Scripted {
        size: u64,
        chunks: Vec<Vec<u8>>,
        then: Option<String>,
    }

    impl Source for Scripted {
        fn size(&self) -> u64 {
            self.size
        }
        fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
            if self.chunks.is_empty() {
                return self.then.clone().map_or(Ok(None), Err);
            }
            Ok(Some(self.chunks.remove(0)))
        }
    }

    fn scripted(src: Scripted) -> Vec<(String, Vec<u8>)> {
        let sha = hex(&Sha256::digest(vec![1u8; 100]));
        let req = ArtifactRequest {
            pid: 9,
            start_ticks: "1".into(),
            sha256: sha,
        };
        let mut out = Vec::new();
        let mut src = Some(src);
        run_fetch_with(&[req], &mut out, u64::MAX, |_| {
            Ok(Box::new(src.take().unwrap()) as Box<dyn Source>)
        })
        .unwrap();
        entries(&out)
    }

    #[test]
    fn failed_or_short_reads_pad_the_entry_and_report() {
        let got = scripted(Scripted {
            size: 100,
            chunks: vec![vec![1u8; 40]],
            then: Some("pid 9: read timed out".into()),
        });
        let mut expect = vec![1u8; 40];
        expect.resize(100, 0);
        assert_eq!(got[0].1, expect);
        assert!(String::from_utf8_lossy(&got[1].1).contains("read timed out"));

        let got = scripted(Scripted {
            size: 100,
            chunks: vec![vec![1u8; 40]],
            then: None,
        });
        assert_eq!(got[0].1, expect);
        assert!(String::from_utf8_lossy(&got[1].1).contains("ended after 40 of 100 bytes"));

        // Longer than the header says: cut at the header size; the right content verifies.
        let got = scripted(Scripted {
            size: 100,
            chunks: vec![vec![1u8; 60], vec![1u8; 60]],
            then: None,
        });
        assert_eq!(got[0].1, vec![1u8; 100]);
        assert_eq!(got[1].1, b"[]");
    }

    #[test]
    fn a_large_file_is_streamed_in_chunks() {
        struct Tracking {
            inner: Box<dyn Source>,
            biggest: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        }
        impl Source for Tracking {
            fn size(&self) -> u64 {
                self.inner.size()
            }
            fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
                let chunk = self.inner.next_chunk()?;
                if let Some(c) = &chunk {
                    self.biggest
                        .fetch_max(c.len(), std::sync::atomic::Ordering::Relaxed);
                }
                Ok(chunk)
            }
        }
        const SIZE: u64 = 48 * 1024 * 1024;
        let (root, mut req) = fixture("sparse", b"");
        let exe = root.join("5/exe");
        std::fs::File::create(&exe).unwrap().set_len(SIZE).unwrap();
        // sha256 of SIZE zero bytes
        let mut h = Sha256::new();
        let zeros = vec![0u8; 1024 * 1024];
        for _ in 0..SIZE / zeros.len() as u64 {
            h.update(&zeros);
        }
        req.sha256 = hex(&h.finalize());
        let biggest = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut written = 0u64;
        struct Count<'a>(&'a mut u64);
        impl Write for Count<'_> {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                *self.0 += b.len() as u64;
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let sha = req.sha256.clone();
        run_fetch_with(&[req.clone()], Count(&mut written), u64::MAX, |r| {
            let exe = open_checked(&root, r, DEFAULT_MAX_BYTES)?;
            let direct = DirectSource {
                left: exe.size,
                exe,
                pid: r.pid,
            };
            Ok(Box::new(Tracking {
                inner: Box::new(direct),
                biggest: biggest.clone(),
            }) as Box<dyn Source>)
        })
        .unwrap();
        assert!(written > SIZE);
        assert_eq!(
            biggest.load(std::sync::atomic::Ordering::Relaxed),
            CHUNK_BYTES
        );
        // the entry verified: no errors.json content beyond "[]" (checked through run_fetch below)
        let got = fetch(&root, &req, DEFAULT_MAX_BYTES);
        assert_eq!(got[0].0, sha);
        assert_eq!(got[1].1, b"[]");
    }

    fn good_source() -> Scripted {
        Scripted {
            size: 100,
            chunks: vec![vec![1u8; 100]],
            then: None,
        }
    }

    #[test]
    fn items_over_the_upload_budget_are_skipped_with_an_error() {
        let sha_a = "a".repeat(64);
        let sha_b = "b".repeat(64);
        let reqs = [sha_a.clone(), sha_b.clone()].map(|sha256| ArtifactRequest {
            pid: 3,
            start_ticks: "1".into(),
            sha256,
        });
        // Room for exactly one 100-byte entry (512 + 512) beyond the reserved tail.
        let budget = TAR_TAIL_RESERVE + entry_bytes(100);
        let mut out = Vec::new();
        run_fetch_with(&reqs, &mut out, budget, |_| {
            Ok(Box::new(good_source()) as Box<dyn Source>)
        })
        .unwrap();
        assert!(out.len() as u64 <= budget);
        let got = entries(&out);
        let names: Vec<_> = got.iter().map(|e| e.0.as_str()).collect();
        assert_eq!(names, [sha_a.as_str(), "errors.json"]);
        let errors = String::from_utf8_lossy(&got[1].1);
        assert!(
            errors.contains(&sha_b) && errors.contains("over the upload budget"),
            "{errors}"
        );
    }

    #[test]
    fn a_candidate_that_cannot_be_read_falls_through_to_the_next_pid() {
        let sha = hex(&Sha256::digest(vec![1u8; 100]));
        let reqs = [4, 5].map(|pid| ArtifactRequest {
            pid,
            start_ticks: "1".into(),
            sha256: sha.clone(),
        });
        let mut out = Vec::new();
        run_fetch_with(&reqs, &mut out, u64::MAX, |req| {
            Ok(Box::new(if req.pid == 4 {
                Scripted {
                    size: 100,
                    chunks: vec![],
                    then: Some("pid 4: read exe: boom".into()),
                }
            } else {
                good_source()
            }) as Box<dyn Source>)
        })
        .unwrap();
        let got = entries(&out);
        assert_eq!(got[0], (sha, vec![1u8; 100]));
        let errors = String::from_utf8_lossy(&got[1].1);
        assert!(errors.contains("pid 4: read exe: boom"), "{errors}");
    }
}
