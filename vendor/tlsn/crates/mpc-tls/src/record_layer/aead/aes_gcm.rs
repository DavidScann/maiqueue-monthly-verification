use std::{future::Future, sync::Arc};

use cipher::{Cipher, CtrBlock, Keystream, aes::Aes128};
use mpz_common::{Context, Flush};
use mpz_fields::gf2_128::Gf2_128;
use mpz_memory_core::{
    Vector,
    binary::{Binary, U8},
};
use mpz_share_conversion::ShareConvert;
use mpz_vm_core::{Vm, prelude::*};
use tracing::instrument;

use crate::{
    Role,
    decode::OneTimePadShared,
    record_layer::{
        TagData,
        aead::{
            AeadError, Block, Ctr, Nonce,
            ghash::{ComputeTagData, ComputeTags, Ghash, MpcGhash, VerifyTagData, VerifyTags},
        },
    },
};

const START_CTR: u32 = 2;

// Only client writes use record numbers as nonces. The remote endpoint can
// send arbitrary explicit nonces, so reads always use the full AES circuit.
enum Stream {
    Full(Keystream<Nonce, Ctr, Block>),
    #[cfg(feature = "experimental-mpc-v3")]
    Short(Keystream<U8, U8, Block>),
}

enum J0 {
    Full(CtrBlock<Nonce, Ctr, Block>),
    #[cfg(feature = "experimental-mpc-v3")]
    Short(CtrBlock<U8, U8, Block>),
}

type TagPad = (J0, OneTimePadShared<[u8; 16]>);

#[cfg(feature = "experimental-mpc-v3")]
fn short_record(nonce: [u8; 8], len: usize) -> Result<u8, AeadError> {
    if len.div_ceil(16) > 256 - START_CTR as usize {
        return Err(AeadError::cipher("counter exceeds short AES profile"));
    }
    u8::try_from(u64::from_be_bytes(nonce))
        .map_err(|_| AeadError::cipher("record number exceeds short AES profile"))
}

impl Stream {
    fn consume(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        nonce: [u8; 8],
        len: usize,
        input: Option<Vector<U8>>,
    ) -> Result<Vector<U8>, AeadError> {
        match self {
            Self::Full(stream) => {
                let blocks = stream.consume(len)?;
                let mut ctr = START_CTR..;
                if let Some(input) = input {
                    let output = blocks.apply(vm, input)?;
                    blocks.assign(vm, nonce, move || ctr.next().unwrap().to_be_bytes())?;
                    Ok(output)
                } else {
                    blocks.assign(vm, nonce, move || ctr.next().unwrap().to_be_bytes())?;
                    Ok(blocks.to_vector(vm, len)?)
                }
            }
            #[cfg(feature = "experimental-mpc-v3")]
            Self::Short(stream) => {
                let record = short_record(nonce, len)?;
                let blocks = stream.consume(len)?;
                let mut ctr = START_CTR as u8..=u8::MAX;
                blocks.assign(vm, record, move || ctr.next().expect("checked block count"))?;
                Ok(match input {
                    Some(input) => blocks.apply(vm, input)?,
                    None => blocks.to_vector(vm, len)?,
                })
            }
        }
    }
}

enum State {
    Init {
        ghash: Box<dyn Ghash + Send + Sync>,
    },
    Setup {
        input: Vector<U8>,
        keystream: Stream,
        j0s: Vec<TagPad>,
        ghash_key_share: OneTimePadShared<[u8; 16]>,
        ghash: Box<dyn Ghash + Send + Sync>,
        ghash_key: Array<U8, 16>,
    },
    Ready {
        input: Vector<U8>,
        keystream: Stream,
        j0s: Vec<TagPad>,
        ghash: Arc<dyn Ghash + Send + Sync>,
        ghash_key: Array<U8, 16>,
    },
    Error,
}

impl State {
    fn take(&mut self) -> Self {
        std::mem::replace(self, State::Error)
    }
}

pub(crate) struct MpcAesGcm {
    role: Role,
    aes: Aes128,
    state: State,
}

impl MpcAesGcm {
    /// Creates a new AES-GCM instance.
    pub(crate) fn new<C>(converter: C, role: Role) -> Self
    where
        C: ShareConvert<Gf2_128> + Flush + Send + Sync + 'static,
    {
        Self {
            role,
            aes: Aes128::default(),
            state: State::Init {
                ghash: Box::new(MpcGhash::new(converter)),
            },
        }
    }

    /// Allocates resources.
    ///
    /// # Arguments
    ///
    /// * `vm` - Virtual machine to allocate in.
    /// * `records` - Number of records to allocate.
    /// * `len` - Length of the input text in bytes.
    /// * bounded_ghash - Restrict preprocessing to the negotiated online limit.
    /// * short_writes - Use the small record-number circuit for client writes.
    pub(crate) fn alloc(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        records: usize,
        len: usize,
        bounded_ghash: bool,
        #[cfg(feature = "experimental-mpc-v3")] short_writes: bool,
    ) -> Result<(), AeadError> {
        let State::Init { mut ghash } = self.state.take() else {
            return Err(AeadError::state("must be in init state to allocate"));
        };

        let zero_block: Array<U8, 16> = vm.alloc()?;
        vm.mark_public(zero_block)?;
        vm.assign(zero_block, [0u8; 16])?;
        vm.commit(zero_block)?;

        ghash.alloc(bounded_ghash.then_some(len))?;
        let ghash_key = self.aes.alloc_block(vm, zero_block)?;
        let ghash_key_share = OneTimePadShared::<[u8; 16]>::new(self.role, ghash_key, vm)?;

        // Short writes share one key/IV prefix. Reserve a separate AES suffix
        // and a fresh secret share for every tag, disjoint from the payload.
        #[cfg(feature = "experimental-mpc-v3")]
        let mut short_blocks = if short_writes {
            self.aes
                .alloc_short_ctr_blocks(vm, len.div_ceil(16) + records)?
        } else {
            Vec::new()
        };
        let mut j0s = Vec::with_capacity(records);
        for _ in 0..records {
            #[cfg(feature = "experimental-mpc-v3")]
            if short_writes {
                let j0 = short_blocks.pop().expect("one block reserved per record");
                let share = OneTimePadShared::new(self.role, j0.output, vm)?;
                j0s.push((J0::Short(j0), share));
                continue;
            }
            let j0 = self.aes.alloc_ctr_block(vm)?;
            let share = OneTimePadShared::new(self.role, j0.output, vm)?;
            j0s.push((J0::Full(j0), share));
        }

        // Allocate encryption/decryption.

        // Round up the length to the nearest multiple of the block size.
        let len = 16 * len.div_ceil(16);

        let input = vm.alloc_vec::<U8>(len)?;
        match self.role {
            Role::Leader => {
                vm.mark_private(input)?;
            }
            Role::Follower => {
                vm.mark_blind(input)?;
            }
        }

        #[cfg(feature = "experimental-mpc-v3")]
        let keystream = if short_writes {
            Stream::Short(Keystream::new(&short_blocks))
        } else {
            Stream::Full(self.aes.alloc_keystream(vm, len)?)
        };

        #[cfg(not(feature = "experimental-mpc-v3"))]
        let keystream = Stream::Full(self.aes.alloc_keystream(vm, len)?);

        self.state = State::Setup {
            input,
            keystream,
            j0s,
            ghash,
            ghash_key_share,
            ghash_key,
        };

        Ok(())
    }

    pub(crate) async fn preprocess(&mut self, ctx: &mut Context) -> Result<(), AeadError> {
        let State::Setup { ghash, .. } = &mut self.state else {
            return Err(AeadError::state("must be in setup state to preprocess"));
        };

        ghash.preprocess(ctx).await?;

        Ok(())
    }

    pub(crate) fn set_key(&mut self, key: Array<U8, 16>) {
        self.aes.set_key(key);
    }

    pub(crate) fn set_iv(&mut self, iv: Array<U8, 4>) {
        self.aes.set_iv(iv);
    }

    pub(crate) async fn setup(&mut self, ctx: &mut Context) -> Result<(), AeadError> {
        let State::Setup {
            input,
            keystream,
            j0s,
            ghash_key_share,
            mut ghash,
            ghash_key,
        } = self.state.take()
        else {
            return Err(AeadError::state("must be in setup state to set up"));
        };

        let key = ghash_key_share.await.map_err(AeadError::tag)?;
        ghash.set_key(key.to_vec())?;
        ghash.setup(ctx).await?;

        self.state = State::Ready {
            input,
            keystream,
            j0s,
            ghash: Arc::from(ghash),
            ghash_key,
        };

        Ok(())
    }

    /// Returns `len` bytes of input and output text.
    ///
    /// The outer context is responsible for assigning to the input text.
    ///
    /// # Arguments
    ///
    /// * `vm` - Virtual machine.
    /// * `explicit_nonce` - Explicit nonce.
    /// * `len` - Number of bytes to take.
    #[instrument(level = "debug", skip_all, err)]
    pub(crate) fn apply_keystream(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        explicit_nonce: Vec<u8>,
        len: usize,
    ) -> Result<(Vector<U8>, Vector<U8>), AeadError> {
        let State::Ready {
            input, keystream, ..
        } = &mut self.state
        else {
            return Err(AeadError::state(
                "must be in ready state to apply keystream",
            ));
        };

        let explicit_nonce: [u8; 8] = explicit_nonce.try_into().map_err(|nonce: Vec<_>| {
            AeadError::cipher(format!(
                "explicit nonce length: expected {}, got {}",
                8,
                nonce.len()
            ))
        })?;

        let block_count = len.div_ceil(16);
        let padded_len = block_count * 16;
        let padding_len = padded_len - len;

        if padded_len > input.len() {
            return Err(AeadError::cipher(format!(
                "input length exceeds allocated: {} > {}",
                padded_len,
                input.len()
            )));
        }

        let mut input = input.split_off(input.len() - padded_len);
        let mut output = keystream.consume(vm, explicit_nonce, padded_len, Some(input))?;

        // Assign zeroes to the padding.
        if padding_len > 0 {
            let padding = input.split_off(input.len() - padding_len);
            // To simplify the impl, we don't mark the padding as public, that's why only
            // the prover assigns it.
            if let Role::Leader = self.role {
                vm.assign(padding, vec![0; padding_len])?;
            }
            vm.commit(padding)?;
            output.truncate(len);
        }

        Ok((input, output))
    }

    /// Returns `len` bytes of keystream.
    ///
    /// # Arguments
    ///
    /// * `vm` - Virtual machine.
    /// * `explicit_nonce` - Explicit nonce.
    /// * `len` - Number of bytes to take.
    #[instrument(level = "debug", skip_all, err)]
    pub(crate) fn take_keystream(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        explicit_nonce: Vec<u8>,
        len: usize,
    ) -> Result<Vector<U8>, AeadError> {
        let State::Ready {
            input, keystream, ..
        } = &mut self.state
        else {
            return Err(AeadError::state("must be in ready state to take keystream"));
        };

        let explicit_nonce: [u8; 8] = explicit_nonce.try_into().map_err(|nonce: Vec<_>| {
            AeadError::cipher(format!(
                "explicit nonce length: expected {}, got {}",
                8,
                nonce.len()
            ))
        })?;

        let block_count = len.div_ceil(16);
        let padded_len = block_count * 16;

        if padded_len > input.len() {
            return Err(AeadError::cipher(format!(
                "input length exceeds allocated: {} > {}",
                padded_len,
                input.len()
            )));
        }

        keystream.consume(vm, explicit_nonce, len, None)
    }

    /// Returns the VM reference to the GHASH key.
    #[instrument(level = "debug", skip_all, err)]
    pub(crate) fn ghash_key(&mut self) -> Result<Array<U8, 16>, AeadError> {
        let key = match self.state {
            State::Setup { ghash_key, .. } => ghash_key,
            State::Ready { ghash_key, .. } => ghash_key,
            _ => {
                return Err(AeadError::state(
                    "must be in setup or ready state to return ghash key",
                ));
            }
        };

        Ok(key)
    }

    /// Computes tags for the provided ciphertext. See
    /// [`verify_tags`](MpcAesGcm::verify_tags) for a method that verifies
    /// tags instead.
    ///
    /// # Arguments
    ///
    /// * `vm` - Virtual machine.
    /// * `explicit_nonce` - Explicit nonce.
    /// * `ciphertext` - Ciphertext to compute the tag for.
    #[instrument(level = "debug", skip_all, err)]
    pub(crate) fn compute_tags<C>(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        ciphertexts: Vec<C>,
        data: Vec<TagData>,
    ) -> Result<ComputeTags, AeadError>
    where
        C: Future<Output = Result<Vec<u8>, AeadError>> + Send + Sync + 'static,
    {
        let State::Ready { j0s, ghash, .. } = &mut self.state else {
            return Err(AeadError::state("must be in ready state to compute tags"));
        };

        if ciphertexts.len() != data.len() {
            return Err(AeadError::tag("ciphertext and data length mismatch"));
        } else if ciphertexts.len() > j0s.len() {
            return Err(AeadError::tag("ciphertext length exceeds allocated"));
        }

        let mut tag_data = Vec::with_capacity(ciphertexts.len());
        for (ciphertext, data) in ciphertexts.into_iter().zip(data) {
            let explicit_nonce: [u8; 8] =
                data.explicit_nonce.try_into().map_err(|nonce: Vec<_>| {
                    AeadError::cipher(format!(
                        "explicit nonce length: expected {}, got {}",
                        8,
                        nonce.len()
                    ))
                })?;
            let (j0, j0_shared) = j0s.pop().expect("j0 length was checked");

            assign_j0(vm, j0, explicit_nonce)?;

            tag_data.push(ComputeTagData {
                j0: j0_shared,
                ciphertext: Box::pin(ciphertext),
                aad: data.aad,
            });
        }

        let tags = ComputeTags::new(self.role, tag_data, ghash.clone());

        Ok(tags)
    }

    /// Verifies the tags for the provided ciphertexts.
    ///
    /// Ciphertexts are only authenticated from the leader's perspective.
    ///
    /// # Arguments
    ///
    /// * `vm` - Virtual machine.
    /// * `data` - Tag data associated with `tags`.
    /// * `ciphertexts` - Ciphertexts to verify the tags for.
    /// * `tags` - Tags to verify.
    pub(crate) fn verify_tags(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        data: Vec<TagData>,
        ciphertexts: Vec<Vec<u8>>,
        tags: Vec<Vec<u8>>,
    ) -> Result<VerifyTags, AeadError> {
        let State::Ready { j0s, ghash, .. } = &mut self.state else {
            return Err(AeadError::state("must be in ready state to verify tags"));
        };

        if ciphertexts.len() != data.len() {
            return Err(AeadError::tag("ciphertext and data length mismatch"));
        } else if ciphertexts.len() != tags.len() {
            return Err(AeadError::tag("ciphertext and tag length mismatch"));
        } else if ciphertexts.len() > j0s.len() {
            return Err(AeadError::tag("ciphertext length exceeds allocated"));
        }

        let mut tag_data = Vec::with_capacity(ciphertexts.len());
        for ((ciphertext, data), tag) in ciphertexts.into_iter().zip(data).zip(tags) {
            let explicit_nonce: [u8; 8] =
                data.explicit_nonce.try_into().map_err(|nonce: Vec<_>| {
                    AeadError::cipher(format!(
                        "explicit nonce length: expected {}, got {}",
                        8,
                        nonce.len()
                    ))
                })?;
            let (j0, j0_shared) = j0s.pop().expect("j0 length was checked");

            assign_j0(vm, j0, explicit_nonce)?;

            tag_data.push(VerifyTagData {
                j0: j0_shared,
                ciphertext,
                aad: data.aad,
                tag,
            });
        }

        let tags = VerifyTags::new(self.role, tag_data, ghash.clone());

        Ok(tags)
    }
}

fn assign_j0(vm: &mut dyn Vm<Binary>, j0: J0, explicit_nonce: [u8; 8]) -> Result<(), AeadError> {
    match j0 {
        J0::Full(block) => {
            vm.assign(block.explicit_nonce, explicit_nonce)?;
            vm.commit(block.explicit_nonce)?;
            vm.assign(block.counter, 1u32.to_be_bytes())?;
            vm.commit(block.counter)?;
        }
        #[cfg(feature = "experimental-mpc-v3")]
        J0::Short(block) => {
            vm.assign(block.explicit_nonce, short_record(explicit_nonce, 0)?)?;
            vm.commit(block.explicit_nonce)?;
            vm.assign(block.counter, 1u8)?;
            vm.commit(block.counter)?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::{
        Aes128Gcm,
        aead::{AeadInPlace, NewAead},
    };
    use mpz_common::{Task, context::test_st_context};
    use mpz_core::Block;
    use mpz_ideal_vm::IdealVm;
    use mpz_memory_core::binary::U8;
    use mpz_share_conversion::ideal::ideal_share_convert;
    use rand::{SeedableRng, rngs::StdRng};
    use rstest::*;
    use tls_core::{
        cipher::make_tls12_aad,
        msgs::enums::{ContentType, ProtocolVersion},
    };

    #[cfg(feature = "experimental-mpc-v3")]
    #[test]
    fn short_record_checks_both_limits_before_assignment() {
        assert_eq!(short_record(255u64.to_be_bytes(), 254 * 16).unwrap(), 255);
        assert!(short_record(256u64.to_be_bytes(), 1).is_err());
        assert!(short_record(u64::MAX.to_be_bytes(), 1).is_err());
        assert!(short_record([0; 8], 254 * 16 + 1).is_err());
        assert!(short_record([0; 8], usize::MAX).is_err());
    }

    #[cfg(feature = "experimental-mpc-v3")]
    #[test]
    fn short_j0_rejects_overflow_before_committing_inputs() {
        let ((mut vm, vars), _) = create_vm([42; 16], [7; 4]);
        let mut aes = Aes128::default();
        aes.set_key(vars.key);
        aes.set_iv(vars.iv);
        let block = aes.alloc_short_ctr_blocks(&mut vm, 1).unwrap()[0];
        assert!(assign_j0(&mut vm, J0::Short(block), 256u64.to_be_bytes()).is_err());
        assign_j0(&mut vm, J0::Short(block), 255u64.to_be_bytes()).unwrap();
    }

    static SHORT_MSG: &[u8] = b"hello world";
    static LONG_MSG: &[u8] = b"this message exceeds one block in length";

    #[derive(Clone, Copy)]
    struct Vars {
        key: Array<U8, 16>,
        iv: Array<U8, 4>,
    }

    #[rstest]
    #[case::short(SHORT_MSG, 1)]
    #[case::long(LONG_MSG, 1)]
    #[case::short_multiple(SHORT_MSG, 3)]
    #[case::long_multiple(LONG_MSG, 3)]
    #[tokio::test]
    async fn test_aes_gcm_encrypt(#[case] msg: &[u8], #[case] count: usize) {
        check_encrypt(msg, count, false).await;
        #[cfg(feature = "experimental-mpc-v3")]
        check_encrypt(msg, count, true).await;
    }

    async fn check_encrypt(msg: &[u8], count: usize, short: bool) {
        let (mut ctx_0, mut ctx_1) = test_st_context(8);

        let key = [42u8; 16];
        let iv = [1, 2, 3, 4];

        let ((mut vm_0, vars_0), (mut vm_1, vars_1)) = create_vm(key, iv);
        let (mut leader, mut follower) = create_pair(vars_0, vars_1);

        leader
            .alloc(
                &mut vm_0,
                count,
                256,
                true,
                #[cfg(feature = "experimental-mpc-v3")]
                short,
            )
            .unwrap();
        follower
            .alloc(
                &mut vm_1,
                count,
                256,
                true,
                #[cfg(feature = "experimental-mpc-v3")]
                short,
            )
            .unwrap();

        run_vms(&mut vm_0, &mut ctx_0, &mut vm_1, &mut ctx_1).await;

        tokio::try_join!(leader.setup(&mut ctx_0), follower.setup(&mut ctx_1)).unwrap();

        // Exercise the largest permitted nonce on the last of several records.
        let max_nonce = if short { 255 } else { u64::MAX };
        for i in 0u64..count as u64 {
            let seq = if i > 0 && i + 1 == count as u64 {
                max_nonce
            } else {
                i
            };
            let explicit_nonce = seq.to_be_bytes().to_vec();
            let (msg_0, ct_0) = leader
                .apply_keystream(&mut vm_0, explicit_nonce.clone(), msg.len())
                .unwrap();
            let (msg_1, ct_1) = follower
                .apply_keystream(&mut vm_1, explicit_nonce.clone(), msg.len())
                .unwrap();

            vm_0.assign(msg_0, msg.to_vec()).unwrap();
            vm_0.commit(msg_0).unwrap();

            vm_1.commit(msg_1).unwrap();

            let ct_0 = vm_0.decode(ct_0).unwrap();
            let ct_1 = vm_1.decode(ct_1).unwrap();

            run_vms(&mut vm_0, &mut ctx_0, &mut vm_1, &mut ctx_1).await;

            let ct_0 = ct_0.await.unwrap();
            let ct_1 = ct_1.await.unwrap();

            let aad = make_tls12_aad(
                seq,
                ContentType::ApplicationData,
                ProtocolVersion::TLSv1_2,
                msg.len(),
            );
            let (expected_ct, expected_tag) = expected(&key, &iv, &explicit_nonce, msg, &aad);
            assert_eq!(ct_0, expected_ct);
            assert_eq!(ct_1, expected_ct);

            let data = || {
                vec![TagData {
                    explicit_nonce: explicit_nonce.clone(),
                    aad: aad.to_vec(),
                }]
            };
            let tags_0 = leader
                .compute_tags(&mut vm_0, vec![std::future::ready(Ok(ct_0))], data())
                .unwrap();
            let tags_1 = follower
                .compute_tags(&mut vm_1, vec![std::future::ready(Ok(ct_1))], data())
                .unwrap();
            run_vms(&mut vm_0, &mut ctx_0, &mut vm_1, &mut ctx_1).await;
            let (tags, follower_tags) =
                tokio::try_join!(tags_0.run(&mut ctx_0), tags_1.run(&mut ctx_1)).unwrap();
            assert_eq!(tags.unwrap(), vec![expected_tag]);
            assert!(follower_tags.is_none());
        }
    }

    #[rstest]
    #[case::short(SHORT_MSG, 1)]
    #[case::long(LONG_MSG, 1)]
    #[case::short_multiple(SHORT_MSG, 3)]
    #[case::long_multiple(LONG_MSG, 3)]
    #[tokio::test]
    async fn test_aes_gcm_decrypt(#[case] msg: &[u8], #[case] count: usize) {
        let (mut ctx_0, mut ctx_1) = test_st_context(8);

        let key = [42u8; 16];
        let iv = [0u8; 4];

        let ((mut vm_0, vars_0), (mut vm_1, vars_1)) = create_vm(key, iv);
        let (mut leader, mut follower) = create_pair(vars_0, vars_1);

        leader
            .alloc(
                &mut vm_0,
                count,
                256,
                true,
                #[cfg(feature = "experimental-mpc-v3")]
                false,
            )
            .unwrap();
        follower
            .alloc(
                &mut vm_1,
                count,
                256,
                true,
                #[cfg(feature = "experimental-mpc-v3")]
                false,
            )
            .unwrap();

        run_vms(&mut vm_0, &mut ctx_0, &mut vm_1, &mut ctx_1).await;

        tokio::try_join!(leader.setup(&mut ctx_0), follower.setup(&mut ctx_1)).unwrap();

        for i in 0u64..count as u64 {
            let explicit_nonce = i.to_be_bytes().to_vec();
            let (ct, _) = expected(&key, &iv, &explicit_nonce, msg, &[]);

            let (ct_0, msg_0) = leader
                .apply_keystream(&mut vm_0, explicit_nonce.clone(), ct.len())
                .unwrap();
            let (ct_1, msg_1) = follower
                .apply_keystream(&mut vm_1, explicit_nonce.clone(), ct.len())
                .unwrap();

            vm_0.assign(ct_0, ct.clone()).unwrap();
            vm_0.commit(ct_0).unwrap();

            vm_1.commit(ct_1).unwrap();

            let msg_0 = vm_0.decode(msg_0).unwrap();
            let msg_1 = vm_1.decode(msg_1).unwrap();

            run_vms(&mut vm_0, &mut ctx_0, &mut vm_1, &mut ctx_1).await;

            let msg_0 = msg_0.await.unwrap();
            let msg_1 = msg_1.await.unwrap();

            assert_eq!(&msg_0, msg);
            assert_eq!(&msg_1, msg);
        }
    }

    fn create_vm(key: [u8; 16], iv: [u8; 4]) -> ((impl Vm<Binary>, Vars), (impl Vm<Binary>, Vars)) {
        let mut vm_0 = IdealVm::new();
        let mut vm_1 = IdealVm::new();

        let key_ref_0 = vm_0.alloc::<Array<U8, 16>>().unwrap();
        vm_0.mark_public(key_ref_0).unwrap();
        vm_0.assign(key_ref_0, key).unwrap();
        vm_0.commit(key_ref_0).unwrap();

        let key_ref_1 = vm_1.alloc::<Array<U8, 16>>().unwrap();
        vm_1.mark_public(key_ref_1).unwrap();
        vm_1.assign(key_ref_1, key).unwrap();
        vm_1.commit(key_ref_1).unwrap();

        let iv_ref_0 = vm_0.alloc::<Array<U8, 4>>().unwrap();
        vm_0.mark_public(iv_ref_0).unwrap();
        vm_0.assign(iv_ref_0, iv).unwrap();
        vm_0.commit(iv_ref_0).unwrap();

        let iv_ref_1 = vm_1.alloc::<Array<U8, 4>>().unwrap();
        vm_1.mark_public(iv_ref_1).unwrap();
        vm_1.assign(iv_ref_1, iv).unwrap();
        vm_1.commit(iv_ref_1).unwrap();

        (
            (
                vm_0,
                Vars {
                    key: key_ref_0,
                    iv: iv_ref_0,
                },
            ),
            (
                vm_1,
                Vars {
                    key: key_ref_1,
                    iv: iv_ref_1,
                },
            ),
        )
    }

    fn create_pair(vars_0: Vars, vars_1: Vars) -> (MpcAesGcm, MpcAesGcm) {
        let mut rng = StdRng::seed_from_u64(0);
        let (c_0, c_1) = ideal_share_convert(Block::random(&mut rng));
        let mut leader = MpcAesGcm::new(c_0, Role::Leader);
        let mut follower = MpcAesGcm::new(c_1, Role::Follower);

        leader.set_key(vars_0.key);
        leader.set_iv(vars_0.iv);

        follower.set_key(vars_1.key);
        follower.set_iv(vars_1.iv);

        (leader, follower)
    }

    async fn run_vms(
        vm_0: &mut (dyn Vm<Binary> + Send),
        ctx_0: &mut Context,
        vm_1: &mut (dyn Vm<Binary> + Send),
        ctx_1: &mut Context,
    ) {
        tokio::join!(
            async {
                vm_0.execute_all(ctx_0).await.unwrap();
            },
            async {
                vm_1.execute_all(ctx_1).await.unwrap();
            }
        );
    }

    fn expected(
        key: &[u8],
        iv: &[u8],
        explicit_nonce: &[u8],
        msg: &[u8],
        aad: &[u8],
    ) -> (Vec<u8>, Vec<u8>) {
        let key: [u8; 16] = key.try_into().unwrap();
        let aes = Aes128Gcm::new(&key.into());

        let mut nonce = [0u8; 12];
        nonce[..4].copy_from_slice(iv);
        nonce[4..].copy_from_slice(explicit_nonce);

        let mut payload = msg.to_vec();
        let tag = aes
            .encrypt_in_place_detached(&nonce.into(), aad, &mut payload)
            .unwrap();

        (payload, tag.to_vec())
    }
}
