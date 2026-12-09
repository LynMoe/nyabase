//! Runs blocking /proc reads on a worker thread with a deadline. Reading another process's exe,
//! cmdline or maps can block for good (a FUSE daemon that never answers, a stalled network file
//! system); a stuck read must cost one process, not the whole sensor. A job that misses its deadline
//! is abandoned together with its thread (which exits when the read finally returns); too many
//! abandoned threads means something is badly wrong and the caller exits so systemd restarts us.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

/// Shared between a job and the waiter: the (extendable) deadline and the "given up" flag.
pub struct Progress {
    base: Instant,
    deadline_ms: AtomicU64,
    abandoned: AtomicBool,
}

impl Progress {
    fn new(timeout: Duration) -> Self {
        let p = Self {
            base: Instant::now(),
            deadline_ms: AtomicU64::new(0),
            abandoned: AtomicBool::new(false),
        };
        p.extend(timeout);
        p
    }

    /// Moves the deadline to `now + extra` (a job that learns it has more work, e.g. hashing a big file).
    pub fn extend(&self, extra: Duration) {
        let at = self.base.elapsed() + extra;
        self.deadline_ms
            .fetch_max(at.as_millis() as u64, Ordering::Relaxed);
    }

    /// Pushes the deadline back by `by` (time the job spent waiting on its consumer, not on a read).
    pub fn postpone(&self, by: Duration) {
        self.deadline_ms
            .fetch_add(by.as_millis() as u64, Ordering::Relaxed);
    }

    fn remaining(&self) -> Duration {
        let at = Duration::from_millis(self.deadline_ms.load(Ordering::Relaxed));
        at.saturating_sub(self.base.elapsed())
    }

    /// True once the waiter gave up: long-running jobs should stop.
    pub fn abandoned(&self) -> bool {
        self.abandoned.load(Ordering::Relaxed)
    }
}

pub enum Outcome<T> {
    Done(T),
    /// The deadline passed; the job's thread was abandoned.
    TimedOut,
    /// So many threads are stuck that the process should exit.
    Overflow,
    /// The job panicked.
    Failed,
}

struct Job {
    progress: Arc<Progress>,
    run: Box<dyn FnOnce(&Progress) + Send>,
}

pub struct Probe {
    timeout: Duration,
    limit: usize,
    live_abandoned: Arc<AtomicUsize>,
    /// Set when a stream gave up on the worker thread: the next job needs a fresh one.
    worker_lost: Arc<AtomicBool>,
    worker: Option<Sender<Job>>,
}

/// What a streamed job has produced so far.
pub enum Next<T> {
    Item(T),
    /// The job finished (or panicked) and dropped its sender.
    End,
    /// The deadline passed; the job's thread was abandoned.
    TimedOut,
}

/// Receiving end of a job that produces several items under one (extendable) deadline.
pub struct ItemStream<T> {
    rx: Receiver<T>,
    progress: Arc<Progress>,
    live_abandoned: Arc<AtomicUsize>,
    worker_lost: Arc<AtomicBool>,
}

impl<T> ItemStream<T> {
    pub fn recv(&mut self) -> Next<T> {
        loop {
            let left = self.progress.remaining();
            if left.is_zero() {
                self.live_abandoned.fetch_add(1, Ordering::Relaxed);
                self.progress.abandoned.store(true, Ordering::Relaxed);
                self.worker_lost.store(true, Ordering::Relaxed);
                return Next::TimedOut;
            }
            match self.rx.recv_timeout(left) {
                Ok(v) => return Next::Item(v),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Next::End,
            }
        }
    }
}

impl Probe {
    pub fn new(timeout: Duration, abandoned_limit: usize) -> Self {
        Self {
            timeout,
            limit: abandoned_limit,
            live_abandoned: Arc::new(AtomicUsize::new(0)),
            worker_lost: Arc::new(AtomicBool::new(false)),
            worker: None,
        }
    }

    /// Abandoned worker threads that have not returned yet.
    pub fn abandoned_threads(&self) -> usize {
        self.live_abandoned.load(Ordering::Relaxed)
    }

    /// True while as many abandoned threads are still stuck as the limit allows.
    pub fn at_limit(&self) -> bool {
        self.abandoned_threads() >= self.limit
    }

    fn spawn(&self) -> Sender<Job> {
        let (tx, rx) = channel::<Job>();
        let live = self.live_abandoned.clone();
        let spawned = thread::Builder::new()
            .name("probe".into())
            .stack_size(512 * 1024)
            .spawn(move || {
                for job in rx {
                    (job.run)(&job.progress);
                    if job.progress.abandoned() {
                        live.fetch_sub(1, Ordering::Relaxed);
                        return;
                    }
                }
            });
        if spawned.is_err() {
            crate::util::log("cannot start a probe thread; exiting");
            std::process::exit(1);
        }
        tx
    }

    /// Starts `job` on the worker thread; it sends items through a channel of `bound` slots (so an
    /// abandoned job holds at most `bound` + 1 items). Not for use together with an unfinished `run`.
    pub fn stream<T, F>(&mut self, bound: usize, job: F) -> Option<ItemStream<T>>
    where
        T: Send + 'static,
        F: FnOnce(&Progress, SyncSender<T>) + Send + 'static,
    {
        if self.worker_lost.swap(false, Ordering::Relaxed) {
            self.worker = None;
        }
        if self.worker.is_none() {
            self.worker = Some(self.spawn());
        }
        let progress = Arc::new(Progress::new(self.timeout));
        let (tx, rx) = sync_channel(bound);
        let sent = self.worker.as_ref().is_some_and(|w| {
            w.send(Job {
                progress: progress.clone(),
                run: Box::new(move |p| job(p, tx)),
            })
            .is_ok()
        });
        if !sent {
            self.worker = None;
            return None;
        }
        Some(ItemStream {
            rx,
            progress,
            live_abandoned: self.live_abandoned.clone(),
            worker_lost: self.worker_lost.clone(),
        })
    }

    pub fn run<T, F>(&mut self, job: F) -> Outcome<T>
    where
        T: Send + 'static,
        F: FnOnce(&Progress) -> T + Send + 'static,
    {
        if self.worker_lost.swap(false, Ordering::Relaxed) {
            self.worker = None;
        }
        if self.worker.is_none() {
            self.worker = Some(self.spawn());
        }
        let progress = Arc::new(Progress::new(self.timeout));
        let (result_tx, result_rx) = channel();
        let sent = self.worker.as_ref().is_some_and(|w| {
            w.send(Job {
                progress: progress.clone(),
                run: Box::new(move |p| {
                    let _ = result_tx.send(job(p));
                }),
            })
            .is_ok()
        });
        if !sent {
            self.worker = None;
            return Outcome::Failed;
        }
        loop {
            let left = progress.remaining();
            if left.is_zero() {
                // Count it before flagging, so the thread's decrement can never come first.
                let live = self.live_abandoned.fetch_add(1, Ordering::Relaxed) + 1;
                progress.abandoned.store(true, Ordering::Relaxed);
                self.worker = None;
                return if live > self.limit {
                    Outcome::Overflow
                } else {
                    Outcome::TimedOut
                };
            }
            match result_rx.recv_timeout(left) {
                Ok(value) => return Outcome::Done(value),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.worker = None;
                    return Outcome::Failed;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finishes_fast_jobs_on_one_thread() {
        let mut probe = Probe::new(Duration::from_secs(2), 4);
        for i in 0..100u32 {
            assert!(matches!(probe.run(move |_| i * 2), Outcome::Done(v) if v == i * 2));
        }
    }

    #[test]
    fn blocked_job_times_out_and_the_next_one_still_runs() {
        let mut probe = Probe::new(Duration::from_millis(100), 4);
        let (release_tx, release_rx) = channel::<()>();
        let started = Instant::now();
        let out = probe.run(move |_| {
            let _ = release_rx.recv(); // blocks like a read on a dead FUSE mount
        });
        assert!(matches!(out, Outcome::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(probe.abandoned_threads(), 1);
        assert!(matches!(probe.run(|_| 7), Outcome::Done(7)));
        // The read finally returns: the abandoned thread exits and stops counting.
        release_tx.send(()).unwrap();
        for _ in 0..100 {
            if probe.abandoned_threads() == 0 {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(probe.abandoned_threads(), 0);
    }

    #[test]
    fn too_many_stuck_threads_overflow() {
        let mut probe = Probe::new(Duration::from_millis(30), 2);
        let mut keep = Vec::new();
        let mut last = None;
        for _ in 0..3 {
            let (tx, rx) = channel::<()>();
            keep.push(tx);
            last = Some(probe.run(move |_| {
                let _ = rx.recv();
            }));
        }
        assert!(matches!(last, Some(Outcome::Overflow)));
    }

    #[test]
    fn a_job_may_extend_its_own_deadline() {
        let mut probe = Probe::new(Duration::from_millis(50), 2);
        let out = probe.run(|p| {
            p.extend(Duration::from_secs(5));
            thread::sleep(Duration::from_millis(200));
            1
        });
        assert!(matches!(out, Outcome::Done(1)));
    }

    #[test]
    fn panicking_job_is_reported() {
        let mut probe = Probe::new(Duration::from_secs(2), 2);
        let out: Outcome<()> = probe.run(|_| panic!("boom"));
        assert!(matches!(out, Outcome::Failed));
        assert!(matches!(probe.run(|_| 3), Outcome::Done(3)));
    }
}
