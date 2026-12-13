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
