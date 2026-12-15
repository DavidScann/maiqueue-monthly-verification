//! PRF configuration.

/// Network mode for the PRF.
#[derive(Debug, Clone, Copy)]
pub enum NetworkMode {
    /// Computes some hashes locally.
    Reduced,
    /// Both peers expand the public HMAC message schedule locally.
    PublicSchedule,
    #[cfg(feature = "experimental-mpc-v3")]
    /// Add each public SHA-256 round constant to the schedule before MPC.
    FoldedSchedule,
    /// Computes the whole PRF in MPC.
    Normal,
}

/// Master secret derivation mode.
#[derive(Debug, Clone, Copy)]
pub enum MSMode {
    /// Standard master secret derivation using `client_random ||
    /// server_random`.
    Standard,
    /// Extended Master Secret (RFC 7627) using session hash.
    Extended,
    /// Master secret is supplied directly via [`Prf::alloc_ms`]; no derivation
    /// from a pre-master secret is performed.
    ///
    /// [`Prf::alloc_ms`]: crate::Prf::alloc_ms
    Direct,
}

/// PRF configuration.
#[derive(Debug, Clone, Copy)]
pub struct PrfConfig {
    /// Network mode.
    pub network: NetworkMode,
    /// Master secret derivation mode.
    pub ms: MSMode,
}

impl PrfConfig {
    /// Creates a new PRF configuration.
    pub fn new(network: NetworkMode, ms: MSMode) -> Self {
        Self { network, ms }
    }
}
