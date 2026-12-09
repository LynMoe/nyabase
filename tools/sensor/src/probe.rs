//! Runs blocking /proc reads on a worker thread with a deadline. Reading another process's exe,
//! cmdline or maps can block for good (a FUSE daemon that never answers, a stalled network file
//! system); a stuck read must cost one process, not the whole sensor. A job that misses its deadline
//! is abandoned together with its thread (which exits when the read finally returns); too many
//! abandoned threads means something is badly wrong and the caller exits so systemd restarts us.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{
    channel, sync_channel, Receiver, RecvTimeoutError, Sender, SyncSender, TryRecvError,
};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Count of abandoned threads that have not returned yet. Every change happens under this lock,
/// together with the job's `done` / `abandoned` state, so a job finishing just as the waiter gives up
/// is counted exactly once (either as finished or as abandoned, never both, never neither).
type Live = Arc<Mutex<usize>>;

fn lock(live: &Live) -> std::sync::MutexGuard<'_, usize> {
    live.lock().unwrap_or_else(|e| e.into_inner())
}

/// Shared between a job and the waiter: the (extendable) deadline and the "given up" flag.
pub struct Progress {
    base: Instant,
    deadline_ms: AtomicU64,
    abandoned: AtomicBool,
    /// The job returned (or unwound); only written under the `live` lock.
    done: AtomicBool,
    /// The job is blocked handing a result to a slow consumer: that is not a stuck read.
    sending: AtomicBool,
    live: Live,
}

impl Progress {
    fn new(timeout: Duration, live: Live) -> Self {
        let p = Self {
            base: Instant::now(),
            deadline_ms: AtomicU64::new(0),
            abandoned: AtomicBool::new(false),
            done: AtomicBool::new(false),
            sending: AtomicBool::new(false),
            live,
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

    /// Runs `f` (a send that may wait for a slow consumer). The wait does not count against the
    /// deadline: the deadline is pushed back by its length, and while it lasts the waiter cannot
    /// time the job out.
    pub fn while_consumer_busy<R>(&self, f: impl FnOnce() -> R) -> R {
        self.sending.store(true, Ordering::SeqCst);
        let started = Instant::now();
        let out = f();
        self.deadline_ms
            .fetch_add(started.elapsed().as_millis() as u64, Ordering::Relaxed);
        self.sending.store(false, Ordering::SeqCst);
        out
    }

    fn remaining(&self) -> Duration {
        let at = Duration::from_millis(self.deadline_ms.load(Ordering::Relaxed));
        at.saturating_sub(self.base.elapsed())
    }

    /// True once the waiter gave up: long-running jobs should stop.
    pub fn abandoned(&self) -> bool {
        self.abandoned.load(Ordering::Relaxed)
    }

    /// The waiter gives up. `Some(live)` (the number of stuck threads including this one) when the job
    /// was still running; `None` when it had just finished, so nothing is abandoned.
    fn abandon(&self) -> Option<usize> {
        let mut live = lock(&self.live);
        if self.done.load(Ordering::Relaxed) || self.abandoned.load(Ordering::Relaxed) {
            return None;
        }
        self.abandoned.store(true, Ordering::Relaxed);
        *live += 1;
        Some(*live)
    }

    /// The job is over. Returns whether it had been abandoned (then its thread must exit and stops
    /// counting). Idempotent.
    fn finish(&self) -> bool {
        let mut live = lock(&self.live);
        if self.done.swap(true, Ordering::Relaxed) {
            return self.abandoned();
        }
        let abandoned = self.abandoned();
        if abandoned {
            *live -= 1;
        }
        abandoned
    }
}

/// Marks the job finished when the worker leaves it, also when the job panics.
struct FinishGuard<'a>(&'a Progress);

impl Drop for FinishGuard<'_> {
    fn drop(&mut self) {
        self.0.finish();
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
    live_abandoned: Live,
    /// Set when a stream gave up on the worker thread: the next job needs a fresh one.
    worker_lost: Arc<AtomicBool>,
    worker: Option<Sender<Job>>,
    /// When the stuck count was first seen at the limit (and has been at it since).
    saturated_since: Option<Instant>,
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
    worker_lost: Arc<AtomicBool>,
}

impl<T> ItemStream<T> {
    pub fn recv(&mut self) -> Next<T> {
        loop {
            // Queued items first: a producer waiting on a full channel always has some, and it is the
            // consumer being slow, not the read.
            match self.rx.try_recv() {
                Ok(v) => return Next::Item(v),
                Err(TryRecvError::Disconnected) => return Next::End,
                Err(TryRecvError::Empty) => {}
            }
            let left = self.progress.remaining();
            let wait = if left.is_zero() {
                if !self.progress.sending.load(Ordering::SeqCst)
                    && self.progress.abandon().is_some()
                {
                    self.worker_lost.store(true, Ordering::Relaxed);
                    return Next::TimedOut;
                }
                // Finished a moment ago, or mid-handover: look at the channel again shortly.
                Duration::from_millis(10)
            } else {
                left
            };
            match self.rx.recv_timeout(wait) {
                Ok(v) => return Next::Item(v),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Next::End,
            }
        }
    }
}

impl<T> Drop for ItemStream<T> {
    /// Dropped while the job still runs (the consumer failed mid-item): the job's thread is no longer
    /// waited for, so it counts as abandoned and the next job gets a fresh thread instead of queueing
    /// behind it.
    fn drop(&mut self) {
        if self.progress.abandon().is_some() {
            self.worker_lost.store(true, Ordering::Relaxed);
        }
    }
}

impl Probe {
    pub fn new(timeout: Duration, abandoned_limit: usize) -> Self {
        Self {
            timeout,
            limit: abandoned_limit,
            live_abandoned: Arc::new(Mutex::new(0)),
            worker_lost: Arc::new(AtomicBool::new(false)),
            worker: None,
            saturated_since: None,
        }
    }

    /// Abandoned worker threads that have not returned yet.
    pub fn abandoned_threads(&self) -> usize {
        *lock(&self.live_abandoned)
    }

    /// True while as many abandoned threads are still stuck as the limit allows.
    pub fn at_limit(&self) -> bool {
        self.abandoned_threads() >= self.limit
    }

    /// How long the stuck count has been at the limit without dropping below it, as seen by calls of
    /// this method (`None` while below).
    pub fn saturated_for(&mut self, now: Instant) -> Option<Duration> {
        if !self.at_limit() {
            self.saturated_since = None;
            return None;
        }
        let since = *self.saturated_since.get_or_insert(now);
        Some(now.saturating_duration_since(since))
    }

    fn spawn(&self) -> Sender<Job> {
        let (tx, rx) = channel::<Job>();
        let spawned = thread::Builder::new()
            .name("probe".into())
            .stack_size(512 * 1024)
            .spawn(move || {
                for job in rx {
                    let abandoned = {
                        let _finish = FinishGuard(&job.progress);
                        (job.run)(&job.progress);
                        job.progress.finish()
                    };
                    if abandoned {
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

    fn prepare(&mut self) -> Arc<Progress> {
        if self.worker_lost.swap(false, Ordering::Relaxed) {
            self.worker = None;
        }
        if self.worker.is_none() {
            self.worker = Some(self.spawn());
        }
        Arc::new(Progress::new(self.timeout, self.live_abandoned.clone()))
    }

    /// Starts `job` on the worker thread; it sends items through a channel of `bound` slots (so an
    /// abandoned job holds at most `bound` + 1 items). Not for use together with an unfinished `run`.
    pub fn stream<T, F>(&mut self, bound: usize, job: F) -> Option<ItemStream<T>>
    where
        T: Send + 'static,
        F: FnOnce(&Progress, SyncSender<T>) + Send + 'static,
    {
        let progress = self.prepare();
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
            worker_lost: self.worker_lost.clone(),
        })
    }

    pub fn run<T, F>(&mut self, job: F) -> Outcome<T>
    where
        T: Send + 'static,
        F: FnOnce(&Progress) -> T + Send + 'static,
    {
        let progress = self.prepare();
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
            let wait = if left.is_zero() {
                if let Some(live) = progress.abandon() {
                    self.worker = None;
                    return if live > self.limit {
                        Outcome::Overflow
                    } else {
                        Outcome::TimedOut
                    };
                }
                // The job finished just now: its result is on the way.
                Duration::from_millis(10)
            } else {
                left
            };
            match result_rx.recv_timeout(wait) {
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

    #[test]
    fn a_slow_consumer_does_not_time_out_a_healthy_producer() {
        let mut probe = Probe::new(Duration::from_millis(100), 2);
        let mut stream = probe
            .stream::<u32, _>(2, |progress, tx| {
                for i in 0..8 {
                    if !progress.while_consumer_busy(|| tx.send(i).is_ok()) {
                        return;
                    }
                }
            })
            .unwrap();
        // Much longer than the deadline, with the producer blocked on the full channel.
        thread::sleep(Duration::from_millis(600));
        let mut got = Vec::new();
        loop {
            match stream.recv() {
                Next::Item(v) => {
                    got.push(v);
                    thread::sleep(Duration::from_millis(150));
                }
                Next::End => break,
                Next::TimedOut => panic!("healthy producer timed out"),
            }
        }
        assert_eq!(got, (0..8).collect::<Vec<_>>());
        assert_eq!(probe.abandoned_threads(), 0);
    }

    #[test]
    fn a_stream_dropped_mid_read_frees_the_worker_for_the_next_job() {
        let mut probe = Probe::new(Duration::from_secs(5), 4);
        let (release_tx, release_rx) = channel::<()>();
        let stream = probe
            .stream::<u32, _>(1, move |_, _tx| {
                let _ = release_rx.recv(); // stuck read
            })
            .unwrap();
        drop(stream);
        assert_eq!(probe.abandoned_threads(), 1);
        // Not queued behind the stuck thread.
        assert!(matches!(probe.run(|_| 5), Outcome::Done(5)));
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
    fn jobs_finishing_at_the_deadline_never_leak_the_count() {
        let mut probe = Probe::new(Duration::from_millis(5), 1_000);
        for i in 0..300u64 {
            let _ = probe.run(move |_| thread::sleep(Duration::from_micros(4_000 + i * 7)));
        }
        for _ in 0..200 {
            if probe.abandoned_threads() == 0 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(probe.abandoned_threads(), 0);
    }

    #[test]
    fn saturation_is_measured_while_at_the_limit() {
        let mut probe = Probe::new(Duration::from_millis(30), 1);
        let now = Instant::now();
        assert_eq!(probe.saturated_for(now), None);
        let (_keep, rx) = channel::<()>();
        assert!(matches!(
            probe.run(move |_| {
                let _ = rx.recv();
            }),
            Outcome::TimedOut
        ));
        assert_eq!(probe.saturated_for(now), Some(Duration::ZERO));
        let later = now + Duration::from_secs(11 * 60);
        assert!(probe.saturated_for(later).unwrap() >= Duration::from_secs(600));
    }
}
