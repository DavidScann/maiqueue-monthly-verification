//! TLSNotary WASM bindings.

#![cfg(target_arch = "wasm32")]
#![deny(unreachable_pub, unused_must_use, clippy::all)]
#![allow(non_snake_case)]

#[cfg(not(feature = "browser-prover"))]
pub mod handler;
mod private_http;
pub use private_http::private_https_request;
pub(crate) mod io;
#[cfg(not(feature = "browser-prover"))]
mod log;
pub mod prover;
pub mod types;
#[cfg(not(feature = "browser-prover"))]
pub mod verifier;

#[cfg(not(feature = "browser-prover"))]
pub use log::{LoggingConfig, LoggingLevel};

use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

// Preserve the two-argument initializer without compiling a logging subscriber.
#[cfg(feature = "browser-prover")]
pub type LoggingConfig = JsValue;

/// Whether this build understands the negotiated CompactV2 profile.
#[wasm_bindgen]
pub fn supports_compact_mpc_v2() -> bool {
    true
}

/// The injected verifier stream also carries encrypted origin traffic.
#[wasm_bindgen]
pub fn supports_proxy_tls_v1() -> bool {
    true
}

/// Initializes the module.
#[wasm_bindgen]
pub async fn initialize(
    logging_config: Option<LoggingConfig>,
    thread_count: usize,
) -> Result<(), JsValue> {
    #[cfg(not(feature = "browser-prover"))]
    log::init_logging(logging_config);
    #[cfg(feature = "browser-prover")]
    let _ = logging_config;

    JsFuture::from(web_spawn::start_spawner()).await?;

    // Initialize rayon global thread pool.
    rayon::ThreadPoolBuilder::new()
        .num_threads(thread_count)
        .spawn_handler(|thread| {
            // Drop join handle.
            let _ = web_spawn::spawn(move || thread.run());
            Ok(())
        })
        .build_global()
        .unwrap_throw();

    Ok(())
}
