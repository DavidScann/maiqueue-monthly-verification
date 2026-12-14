//! Bounded native proof admission, independent of unauthenticated registration.
use std::sync::OnceLock;
use tokio::sync::Semaphore;

pub fn capacity() -> &'static Semaphore {
    static CAPACITY: OnceLock<Semaphore> = OnceLock::new();
    CAPACITY.get_or_init(|| {
        let value = std::env::var("TLSN_MAX_CONCURRENT_PROOFS").ok();
        let limit = match value {
            None => 2,
            Some(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=4).contains(n))
                .expect("TLSN_MAX_CONCURRENT_PROOFS must be an integer from 1 to 4"),
        };
        Semaphore::new(limit)
    })
}

use std::{future::Future, sync::Arc, time::Duration};
use tokio::{
    sync::Notify,
    time::{timeout, Instant},
};

// Poor mobile links are the normal case. A proof may use the whole signed
// ticket, and only five silent minutes count as a dead prover. Waiting on a
// slow SEGA response through the relay sends nothing to the verifier.
const IDLE: Duration = Duration::from_secs(300);
const ACTIVE: Duration = Duration::from_secs(1800);

pub fn proof_budget(expires_at: Option<u64>, now: u64) -> Duration {
    match expires_at {
        Some(end) => Duration::from_millis(end.saturating_sub(now)).min(ACTIVE),
        None => IDLE,
    }
}

// Only data consumed from the proof stream resets the idle timer. Neither
// unsolicited control messages nor periodic WebSocket pings count as progress.
pub async fn run_until_deadline<T>(
    deadline: Instant,
    activity: Arc<Notify>,
    proof: impl Future<Output = T>,
) -> Result<T, ()> {
    let inactive = async { while timeout(IDLE, activity.notified()).await.is_ok() {} };
    tokio::select! {
        biased;
        _ = tokio::time::sleep_until(deadline) => Err(()),
        _ = inactive => Err(()),
        result = proof => Ok(result),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::sleep;

    #[test]
    fn only_a_current_ticket_extends_the_proof_budget() {
        assert_eq!(proof_budget(None, 10), IDLE);
        assert_eq!(proof_budget(Some(9), 10), Duration::ZERO);
        assert_eq!(proof_budget(Some(15), 10), Duration::from_millis(5));
        assert_eq!(proof_budget(Some(1_800_000), 0), ACTIVE);
    }

    #[tokio::test(start_paused = true)]
    async fn slow_proof_can_finish_while_progress_continues() {
        let activity = Arc::new(Notify::new());
        let start = Instant::now();
        let proof = async {
            for _ in 0..3 {
                sleep(Duration::from_secs(250)).await;
                activity.notify_one();
            }
        };
        assert!(run_until_deadline(start + ACTIVE, activity.clone(), proof)
            .await
            .is_ok());
        assert_eq!(start.elapsed(), Duration::from_secs(750));
    }

    #[tokio::test(start_paused = true)]
    async fn inactivity_and_hard_expiry_are_independent() {
        for keep_sending in [false, true] {
            let activity = Arc::new(Notify::new());
            let start = Instant::now();
            let proof = async {
                loop {
                    sleep(Duration::from_secs(30)).await;
                    if keep_sending {
                        activity.notify_one();
                    }
                }
            };
            let limit = Duration::from_secs(487);
            assert!(run_until_deadline(start + limit, activity.clone(), proof)
                .await
                .is_err());
            assert_eq!(start.elapsed(), if keep_sending { limit } else { IDLE });
        }
    }
}
