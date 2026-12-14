mod compute;
mod verify;

pub(crate) use compute::{ComputeTagData, ComputeTags};
pub(crate) use verify::{VerifyTagData, VerifyTags};

use std::{fmt::Debug, ops::Add};

use async_trait::async_trait;
use mpz_common::{Context, Flush, future::Output};
use mpz_core::Block;
use mpz_fields::{Field, gf2_128::Gf2_128};
use mpz_share_conversion::{AdditiveToMultiplicative, MultiplicativeToAdditive};
use serde::{Deserialize, Serialize};

use crate::record_layer::aead::AeadError;

/// Maximum exponent used in GHASH.
const MAX_POWER: usize = 1026;

// TLS 1.2 has a single 13-byte AAD block and a final length block.
// Cap before arithmetic and round up to a whole pair of odd/even powers.
// Online limits include handshake and alert data in both directions.
fn required_powers(online_limit: usize) -> usize {
    (online_limit.clamp(32, 16384).div_ceil(16) + 2).next_multiple_of(2)
}

#[async_trait]
pub(crate) trait Ghash {
    /// Allocates resources needed for GHASH.
    fn alloc(&mut self, online_limit: Option<usize>) -> Result<(), GhashError>;

    /// Preprocesses GHASH.
    async fn preprocess(&mut self, ctx: &mut Context) -> Result<(), GhashError>;

    /// Sets the additive key share for the hash function.
    fn set_key(&mut self, key: Vec<u8>) -> Result<(), GhashError>;

    /// Sets up GHASH, computing the key shares.
    async fn setup(&mut self, ctx: &mut Context) -> Result<(), GhashError>;

    /// Computes the GHASH tag share.
    fn compute(&self, input: &[u8]) -> Result<Vec<u8>, GhashError>;
}

/// MPC GHASH implementation.
pub(crate) struct MpcGhash<C> {
    state: State,
    converter: C,
    powers: Option<usize>,
}

#[derive(Debug)]
enum State {
    Init,
    SetKey { key: Gf2_128 },
    Ready { shares: Vec<Gf2_128> },
    Error,
}

impl State {
    fn take(&mut self) -> Self {
        std::mem::replace(self, State::Error)
    }
}

impl<C> MpcGhash<C> {
    /// Creates a new instance.
    ///
    /// # Arguments
    ///
    /// * `converter` - GF2_128 share converter.
    pub(crate) fn new(converter: C) -> Self {
        Self {
            state: State::Init,
            converter,
            powers: None,
        }
    }
}

#[async_trait]
impl<C> Ghash for MpcGhash<C>
where
    C: AdditiveToMultiplicative<Gf2_128> + Flush + Send,
    C: MultiplicativeToAdditive<Gf2_128> + Flush + Send,
{
    fn alloc(&mut self, online_limit: Option<usize>) -> Result<(), GhashError> {
        if self.powers.is_none() {
            let powers = online_limit.map_or(MAX_POWER, required_powers);
            // Odd powers are computed using M2A, even powers are computed
            // locally. We need one extra A2M conversion in the beginning.
            // Both M2A and A2M, each require a single OLE.
            AdditiveToMultiplicative::<Gf2_128>::alloc(&mut self.converter, 1)
                .map_err(GhashError::conversion)?;

            // -1 because the odd power H^1 is already known at this point.
            MultiplicativeToAdditive::<Gf2_128>::alloc(&mut self.converter, (powers / 2) - 1)
                .map_err(GhashError::conversion)?;

            self.powers = Some(powers);
        }

        Ok(())
    }

    async fn preprocess(&mut self, ctx: &mut Context) -> Result<(), GhashError> {
        self.converter
            .flush(ctx)
            .await
            .map_err(GhashError::conversion)
    }

    fn set_key(&mut self, key: Vec<u8>) -> Result<(), GhashError> {
        if key.len() != 16 {
            return Err(ErrorRepr::KeyLength {
                expected: 16,
                actual: key.len(),
            }
            .into());
        }

        let State::Init = self.state.take() else {
            return Err(GhashError::state("Key already set"));
        };

        let mut h_additive = [0u8; 16];
        h_additive.copy_from_slice(key.as_slice());

        // GHASH reflects the bits of the key.
        let h_additive = Gf2_128::new(u128::from_be_bytes(h_additive).reverse_bits());

        self.state = State::SetKey { key: h_additive };

        Ok(())
    }

    async fn setup(&mut self, ctx: &mut Context) -> Result<(), GhashError> {
        let State::SetKey { key: add_key } = self.state.take() else {
            return Err(GhashError::state("cannot setup before key is set"));
        };

        let mut mult_key = self
            .converter
            .queue_to_multiplicative(&[add_key])
            .map_err(GhashError::conversion)?;

        self.converter
            .flush(ctx)
            .await
            .map_err(GhashError::conversion)?;

        let mult_key = mult_key
            .try_recv()
            .map_err(GhashError::conversion)?
            .expect("share should be computed")
            .shares[0];

        // Compute the odd powers of the multiplicative key share.
        //
        // The public power count is even. H^1 is already available.
        let powers = self
            .powers
            .ok_or_else(|| GhashError::state("GHASH not allocated"))?;
        let odd_shares: Vec<_> = (0..powers)
            .scan(mult_key, |acc, _| {
                let power_n = *acc;
                *acc = power_n * mult_key;
                Some(power_n)
            })
            // Start from H^3.
            .skip(2)
            // Skip even powers.
            .step_by(2)
            .collect();

        // Compute the additive shares of the odd powers.
        let mut add_shares_odd = self
            .converter
            .queue_to_additive(&odd_shares)
            .map_err(GhashError::conversion)?;

        self.converter
            .flush(ctx)
            .await
            .map_err(GhashError::conversion)?;

        let add_shares_odd = add_shares_odd
            .try_recv()
            .map_err(GhashError::conversion)?
            .expect("share should be computed")
            .shares;

        let shares = compute_shares(add_key, &add_shares_odd);

        self.state = State::Ready { shares };

        Ok(())
    }

    fn compute(&self, input: &[u8]) -> Result<Vec<u8>, GhashError> {
        let State::Ready { shares } = &self.state else {
            return Err(GhashError::state("key shares are not computed"));
        };

        // Divide by block length and round up.
        let block_count = input.len() / 16 + !input.len().is_multiple_of(16) as usize;

        if block_count > shares.len() {
            return Err(ErrorRepr::InputLength {
                len: input.len(),
                max: shares.len() * 16,
            }
            .into());
        }

        let mut input = input.to_vec();

        // Pad input to a multiple of 16 bytes.
        input.resize(block_count * 16, 0);

        // Convert input to blocks.
        let blocks = input
            .chunks_exact(16)
            .map(|chunk| {
                let mut block = [0u8; 16];
                block.copy_from_slice(chunk);
                Block::from(block)
            })
            .collect::<Vec<Block>>();

        let offset = shares.len() - blocks.len();
        let tag: Block = blocks
            .iter()
            .zip(shares.iter().rev().skip(offset))
            .fold(Gf2_128::zero(), |acc, (block, share)| {
                acc + Gf2_128::from(block.reverse_bits()) * *share
            })
            .into();

        Ok(tag.reverse_bits().to_bytes().to_vec())
    }
}

/// Computes shares of powers of H.
///
/// # Arguments
///
/// * `key` - Additive share of H.
/// * `odd_powers` - Additive shares of odd powers of H starting at H^3.
fn compute_shares(key: Gf2_128, odd_powers: &[Gf2_128]) -> Vec<Gf2_128> {
    let powers = 2 * (odd_powers.len() + 1);
    let mut shares = Vec::with_capacity(powers);

    // H^1
    shares.push(key);

    let mut odd_idx = 0;
    for i in 2..=powers {
        if i % 2 == 0 {
            // Even power, compute by squaring the square root power.
            let base = shares[i / 2 - 1];
            shares.push(base * base);
        } else {
            // Odd power.
            shares.push(odd_powers[odd_idx]);
            odd_idx += 1;
        }
    }

    shares
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TagShare([u8; 16]);

impl Add for TagShare {
    type Output = Vec<u8>;

    fn add(self, rhs: Self) -> Self::Output {
        self.0
            .iter()
            .zip(rhs.0)
            .map(|(a, b)| *a ^ b)
            .collect::<Vec<_>>()
    }
}

/// Builds padded data for GHASH.
fn build_ghash_data(mut aad: Vec<u8>, mut ciphertext: Vec<u8>) -> Vec<u8> {
    let associated_data_bitlen = (aad.len() as u64) * 8;
    let text_bitlen = (ciphertext.len() as u64) * 8;

    let len_block = ((associated_data_bitlen as u128) << 64) + (text_bitlen as u128);

    // Pad data to be a multiple of 16 bytes.
    let aad_padded_block_count = (aad.len() / 16) + !aad.len().is_multiple_of(16) as usize;
    aad.resize(aad_padded_block_count * 16, 0);

    let ciphertext_padded_block_count =
        (ciphertext.len() / 16) + !ciphertext.len().is_multiple_of(16) as usize;
    ciphertext.resize(ciphertext_padded_block_count * 16, 0);

    let mut data: Vec<u8> = Vec::with_capacity(aad.len() + ciphertext.len() + 16);
    data.extend(aad);
    data.extend(ciphertext);
    data.extend_from_slice(&len_block.to_be_bytes());

    data
}

#[derive(Debug, thiserror::Error)]
#[error(transparent)]
pub(crate) struct GhashError(#[from] ErrorRepr);

impl GhashError {
    fn conversion<E>(error: E) -> Self
    where
        E: Into<Box<dyn std::error::Error + Send + Sync + 'static>>,
    {
        Self(ErrorRepr::ShareConversion(error.into()))
    }

    fn state(reason: impl ToString) -> Self {
        Self(ErrorRepr::State(reason.to_string()))
    }
}

#[derive(Debug, thiserror::Error)]
#[error("ghash error: {0}")]
enum ErrorRepr {
    #[error("share conversion error: {0}")]
    ShareConversion(Box<dyn std::error::Error + Send + Sync + 'static>),
    #[error("invalid state: {0}")]
    State(String),
    #[error("incorrect key length, expected: {expected}, actual: {actual}")]
    KeyLength { expected: usize, actual: usize },
    #[error("input length exceeds maximum: {len} > {max}")]
    InputLength { len: usize, max: usize },
}

impl From<GhashError> for AeadError {
    fn from(value: GhashError) -> Self {
        AeadError::tag(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ghash_rc::{
        GHash as GhashReference,
        universal_hash::{KeyInit, UniversalHash as UniversalHashReference},
    };
    use mpz_common::context::test_st_context;
    use mpz_core::Block;
    use mpz_fields::{UniformRand, gf2_128::Gf2_128};
    use mpz_share_conversion::ideal::{
        IdealShareConvertReceiver, IdealShareConvertSender, ideal_share_convert,
    };
    use rand::{Rng, SeedableRng, rngs::StdRng};

    fn create_pair(
        online_limit: Option<usize>,
    ) -> (
        MpcGhash<IdealShareConvertSender<Gf2_128>>,
        MpcGhash<IdealShareConvertReceiver<Gf2_128>>,
    ) {
        let (convert_a, convert_b) = ideal_share_convert(Block::ZERO);

        let (mut sender, mut receiver) = (MpcGhash::new(convert_a), MpcGhash::new(convert_b));
        sender.alloc(online_limit).unwrap();
        receiver.alloc(online_limit).unwrap();

        (sender, receiver)
    }

    #[tokio::test]
    async fn bounded_tables_match_reference_and_fail_closed() {
        assert_eq!(required_powers(usize::MAX), MAX_POWER);
        for (limit, powers) in [
            (32, 4),
            (33, 6),
            (416, 28),
            (544, 36),
            (1184, 76),
            (16384, 1026),
        ] {
            assert_eq!(required_powers(limit), powers);
            let (mut ctx_a, mut ctx_b) = test_st_context(8);
            let (mut a, mut b) = create_pair(Some(limit));
            let key = 0x918bc3a71c96485ae630c014ac784e9d_u128;
            a.set_key((key ^ 42).to_be_bytes().to_vec()).unwrap();
            b.set_key(42_u128.to_be_bytes().to_vec()).unwrap();
            tokio::try_join!(a.setup(&mut ctx_a), b.setup(&mut ctx_b)).unwrap();
            for size in [0, 1, 15, 16, 17, limit - 1, limit] {
                let message = build_ghash_data(vec![17; 13], vec![55; size]);
                let x = a.compute(&message).unwrap();
                let y = b.compute(&message).unwrap();
                let tag: Vec<u8> = x.iter().zip(y).map(|(u, v)| u ^ v).collect();
                assert_eq!(tag, ghash_reference_impl(key, &message));
            }
            assert!(a.compute(&vec![0; powers * 16 + 1]).is_err());
        }
    }

    #[test]
    fn test_compute_shares() {
        let mut rng = StdRng::seed_from_u64(0);

        let key = Gf2_128::rand(&mut rng);
        let expected_powers: Vec<_> = (0..MAX_POWER)
            .scan(key, |acc, _| {
                let power_n = *acc;
                *acc = power_n * key;
                Some(power_n)
            })
            .collect();

        let odd_powers = expected_powers
            .iter()
            .skip(2)
            .step_by(2)
            .cloned()
            .collect::<Vec<_>>();

        let powers = compute_shares(key, &odd_powers);

        assert_eq!(powers, expected_powers);
    }

    #[tokio::test]
    async fn test_ghash_output() {
        let (mut ctx_a, mut ctx_b) = test_st_context(8);
        let mut rng = StdRng::seed_from_u64(0);
        let h: u128 = rng.random();
        let sender_key: u128 = rng.random();
        let receiver_key: u128 = h ^ sender_key;

        let message: Vec<u8> = (0..16).map(|_| rng.random()).collect();

        let (mut sender, mut receiver) = create_pair(None);
        sender.set_key(sender_key.to_be_bytes().to_vec()).unwrap();
        receiver
            .set_key(receiver_key.to_be_bytes().to_vec())
            .unwrap();

        tokio::try_join!(sender.setup(&mut ctx_a), receiver.setup(&mut ctx_b)).unwrap();

        let sender_share = sender.compute(&message).unwrap();
        let receiver_share = receiver.compute(&message).unwrap();

        let tag = sender_share
            .iter()
            .zip(receiver_share.iter())
            .map(|(a, b)| a ^ b)
            .collect::<Vec<u8>>();

        assert_eq!(tag, ghash_reference_impl(h, &message));
    }

    #[tokio::test]
    async fn test_ghash_output_padded() {
        let (mut ctx_a, mut ctx_b) = test_st_context(8);
        let mut rng = StdRng::seed_from_u64(0);
        let h: u128 = rng.random();
        let sender_key: u128 = rng.random();
        let receiver_key: u128 = h ^ sender_key;

        // Message length is not a multiple of the block length.
        let message: Vec<u8> = (0..14).map(|_| rng.random()).collect();

        let (mut sender, mut receiver) = create_pair(None);

        sender.set_key(sender_key.to_be_bytes().to_vec()).unwrap();
        receiver
            .set_key(receiver_key.to_be_bytes().to_vec())
            .unwrap();

        tokio::try_join!(sender.setup(&mut ctx_a), receiver.setup(&mut ctx_b)).unwrap();

        let sender_share = sender.compute(&message).unwrap();
        let receiver_share = receiver.compute(&message).unwrap();

        let tag = sender_share
            .iter()
            .zip(receiver_share.iter())
            .map(|(a, b)| a ^ b)
            .collect::<Vec<u8>>();

        assert_eq!(tag, ghash_reference_impl(h, &message));
    }

    #[tokio::test]
    async fn test_ghash_long_message() {
        let (mut ctx_a, mut ctx_b) = test_st_context(8);
        let mut rng = StdRng::seed_from_u64(0);
        let h: u128 = rng.random();
        let sender_key: u128 = rng.random();
        let receiver_key: u128 = h ^ sender_key;

        // A longer message.
        let long_message: Vec<u8> = (0..30).map(|_| rng.random()).collect();

        let (mut sender, mut receiver) = create_pair(None);

        sender.set_key(sender_key.to_be_bytes().to_vec()).unwrap();
        receiver
            .set_key(receiver_key.to_be_bytes().to_vec())
            .unwrap();

        tokio::try_join!(sender.setup(&mut ctx_a), receiver.setup(&mut ctx_b)).unwrap();

        let sender_share = sender.compute(&long_message).unwrap();
        let receiver_share = receiver.compute(&long_message).unwrap();

        let tag = sender_share
            .iter()
            .zip(receiver_share.iter())
            .map(|(a, b)| a ^ b)
            .collect::<Vec<u8>>();

        assert_eq!(tag, ghash_reference_impl(h, &long_message));
    }

    #[tokio::test]
    async fn test_ghash_repeated() {
        let (mut ctx_a, mut ctx_b) = test_st_context(8);
        let mut rng = StdRng::seed_from_u64(0);
        let h: u128 = rng.random();
        let sender_key: u128 = rng.random();
        let receiver_key: u128 = h ^ sender_key;

        // Two messages.
        let first_message: Vec<u8> = (0..14).map(|_| rng.random()).collect();
        let second_message: Vec<u8> = (0..32).map(|_| rng.random()).collect();

        let (mut sender, mut receiver) = create_pair(None);

        sender.set_key(sender_key.to_be_bytes().to_vec()).unwrap();
        receiver
            .set_key(receiver_key.to_be_bytes().to_vec())
            .unwrap();

        tokio::try_join!(sender.setup(&mut ctx_a), receiver.setup(&mut ctx_b)).unwrap();

        // Compute and check first message.
        let sender_share = sender.compute(&first_message).unwrap();
        let receiver_share = receiver.compute(&first_message).unwrap();

        let tag = sender_share
            .iter()
            .zip(receiver_share.iter())
            .map(|(a, b)| a ^ b)
            .collect::<Vec<u8>>();

        assert_eq!(tag, ghash_reference_impl(h, &first_message));

        // Compute and check second message.
        let sender_share = sender.compute(&second_message).unwrap();
        let receiver_share = receiver.compute(&second_message).unwrap();

        let tag = sender_share
            .iter()
            .zip(receiver_share.iter())
            .map(|(a, b)| a ^ b)
            .collect::<Vec<u8>>();

        assert_eq!(tag, ghash_reference_impl(h, &second_message));
    }

    fn ghash_reference_impl(h: u128, message: &[u8]) -> Vec<u8> {
        let mut ghash = GhashReference::new(&h.to_be_bytes().into());
        ghash.update_padded(message);
        let mac = ghash.finalize();
        mac.to_vec()
    }
}
