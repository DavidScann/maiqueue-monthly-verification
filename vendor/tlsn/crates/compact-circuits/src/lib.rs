//! MPZ's circuit exports with compact, lossless storage on the browser target.
pub use mpz_circuits_core::*;
#[cfg(not(target_arch = "wasm32"))]
pub use mpz_circuits_data::*;

#[cfg(target_arch = "wasm32")]
mod unpack;

#[cfg(target_arch = "wasm32")]
macro_rules! circuit {
    ($feature:literal, $name:ident) => {
        #[cfg(feature = $feature)]
        pub static $name: once_cell::sync::Lazy<std::sync::Arc<Circuit>> =
            once_cell::sync::Lazy::new(|| {
                let packed = include_bytes!(concat!(env!("OUT_DIR"), "/", stringify!($name)));
                std::sync::Arc::new(unpack::circuit(packed))
            });
    };
}

#[cfg(target_arch = "wasm32")]
include!("circuits.rs");
#[cfg(target_arch = "wasm32")]
circuits!();
