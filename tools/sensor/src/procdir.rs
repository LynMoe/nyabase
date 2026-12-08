//! One opened `/proc/<pid>` (or `/proc/<pid>/task/<tid>`) directory. Every read goes through `openat`
//! on that descriptor, so a pid that is reused while we read cannot mix two processes into one record:
//! the descriptor keeps pointing at the original (now dead) process and later reads fail.

use std::ffi::{CStr, CString, OsString};
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

pub struct ProcDir {
    fd: OwnedFd,
}

fn cstring(bytes: &[u8]) -> io::Result<CString> {
    CString::new(bytes).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
}

fn openat(dir: RawFd, name: &CStr, flags: libc::c_int) -> io::Result<OwnedFd> {
    // SAFETY: `name` is NUL-terminated; the returned fd (if any) is owned by us.
    let fd = unsafe { libc::openat(dir, name.as_ptr(), flags | libc::O_CLOEXEC) };
    if fd < 0 {
        Err(io::Error::last_os_error())
    } else {
        // SAFETY: openat returned a fresh descriptor.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }
}

impl ProcDir {
    pub fn open(root: &Path, pid: u32) -> io::Result<Self> {
        let path = cstring(root.join(pid.to_string()).as_os_str().as_bytes())?;
        let fd = openat(libc::AT_FDCWD, &path, libc::O_RDONLY | libc::O_DIRECTORY)?;
        Ok(Self { fd })
    }

    /// Opens the pid directory and checks that the process still has the start time the caller saw
    /// (otherwise the pid was reused: reported as `NotFound`, like a vanished process).
    pub fn open_verified(root: &Path, pid: u32, start_ticks: u64) -> io::Result<Self> {
        let dir = Self::open(root, pid)?;
        let (text, _) = dir.read_string("stat", 16 * 1024)?;
        match crate::parse::parse_stat(&text) {
            Some(stat) if stat.start_ticks == start_ticks => Ok(dir),
            _ => Err(io::Error::from(io::ErrorKind::NotFound)),
        }
    }

    /// The directory the per-process facts are read from: the process itself, or one of its live
    /// threads when the leader already exited (a zombie leader has no mm, namespaces or fd table).
    pub fn view(root: &Path, pid: u32, start_ticks: u64, tid: Option<u32>) -> io::Result<Self> {
        let dir = Self::open_verified(root, pid, start_ticks)?;
        match tid {
            None => Ok(dir),
            Some(tid) => dir.sub("task")?.sub(&tid.to_string()),
        }
    }

    pub fn sub(&self, name: &str) -> io::Result<ProcDir> {
        let fd = openat(
            self.fd.as_raw_fd(),
            &cstring(name.as_bytes())?,
            libc::O_RDONLY | libc::O_DIRECTORY,
        )?;
        Ok(ProcDir { fd })
    }

    pub fn open_file(&self, name: &str) -> io::Result<File> {
        let fd = openat(
            self.fd.as_raw_fd(),
            &cstring(name.as_bytes())?,
            libc::O_RDONLY | libc::O_NOCTTY,
        )?;
        Ok(File::from(fd))
    }

    /// Reads at most `cap` bytes; the flag says more was available.
    pub fn read(&self, name: &str, cap: usize) -> io::Result<(Vec<u8>, bool)> {
        let file = self.open_file(name)?;
        let mut buf = Vec::new();
        file.take(cap as u64 + 1).read_to_end(&mut buf)?;
        let more = buf.len() > cap;
        buf.truncate(cap);
        Ok((buf, more))
    }

    pub fn read_string(&self, name: &str, cap: usize) -> io::Result<(String, bool)> {
        let (bytes, more) = self.read(name, cap)?;
        Ok((String::from_utf8_lossy(&bytes).into_owned(), more))
    }

    pub fn read_link(&self, name: &str) -> io::Result<PathBuf> {
        let c = cstring(name.as_bytes())?;
        let mut buf = vec![0u8; 8192];
        // SAFETY: buf is valid for buf.len() bytes; c is NUL-terminated.
        let n = unsafe {
            libc::readlinkat(
                self.fd.as_raw_fd(),
                c.as_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
            )
        };
        if n < 0 {
            return Err(io::Error::last_os_error());
        }
        buf.truncate(n as usize);
        Ok(PathBuf::from(OsString::from_vec(buf)))
    }

    /// Names in the sub-directory `name`, at most `cap`; the flag says there were more.
    pub fn list(&self, name: &str, cap: usize) -> io::Result<(Vec<OsString>, bool)> {
        let sub = self.sub(name)?;
        // SAFETY: fdopendir takes ownership of the descriptor on success.
        let raw = std::os::fd::IntoRawFd::into_raw_fd(sub.fd);
        let dirp = unsafe { libc::fdopendir(raw) };
        if dirp.is_null() {
            let err = io::Error::last_os_error();
            // SAFETY: fdopendir failed, so the descriptor is still ours.
            unsafe { libc::close(raw) };
            return Err(err);
        }
        let mut names = Vec::new();
        let mut more = false;
        loop {
            // SAFETY: dirp is a valid open DIR*; the returned entry is used before the next call.
            let ent = unsafe { libc::readdir(dirp) };
            if ent.is_null() {
                break;
            }
            // SAFETY: d_name is a NUL-terminated string inside the dirent.
            let entry = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()) }.to_bytes();
            if entry == b"." || entry == b".." {
                continue;
            }
            if names.len() >= cap {
                more = true;
                break;
            }
            names.push(OsString::from_vec(entry.to_vec()));
        }
        // SAFETY: closes the DIR* and its descriptor exactly once.
        unsafe { libc::closedir(dirp) };
        Ok((names, more))
    }
}
