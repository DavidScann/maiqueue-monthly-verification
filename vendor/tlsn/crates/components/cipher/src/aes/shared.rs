//! Split the pinned AES circuit into two calls. Only the circuit *description*
//! is static. The first call's result is secret VM memory under one key and IV.
//! Every block still has separate public inputs and its own garbled suffix.
use super::{Aes128, AesError, ErrorKind};
use crate::CtrBlock;
use mpz_circuits::{AES128_POST_KS, Circuit, CircuitBuilder, Feed, Gate, GateType, Node};
use mpz_memory_core::binary::{Binary, U8};
use mpz_vm_core::{Call, Vm, prelude::*};
use std::sync::{Arc, LazyLock};

type Block = Array<U8, 16>;
type Boundary = Array<U8, 180>;

impl Aes128 {
    /// Allocate TLS write blocks with an eight-byte big-endian record number
    /// and four-byte big-endian counter, each in 0..=255. The high bytes are
    /// zero by construction. Callers must check the bounds before conversion.
    /// Allocate all tag and payload blocks together to share one prefix.
    pub fn alloc_short_ctr_blocks(
        &mut self,
        vm: &mut dyn Vm<Binary>,
        count: usize,
    ) -> Result<Vec<CtrBlock<U8, U8, Block>>, AesError> {
        let iv = self
            .iv
            .ok_or_else(|| AesError::new(ErrorKind::Iv, "iv not set"))?;
        self.key
            .ok_or_else(|| AesError::new(ErrorKind::Key, "key not set"))?;
        if count == 0 {
            return Ok(Vec::new());
        }
        if self.key_schedule.is_none() {
            self.key_schedule = Some(self.alloc_key_schedule(vm)?);
        }
        let schedule = self.key_schedule.expect("key schedule was set");
        let vm_err = |e| AesError::new(ErrorKind::Vm, e);
        let prefix: Boundary = vm
            .call(
                Call::builder(SPLIT.prefix.clone())
                    .arg(schedule)
                    .arg(iv)
                    .build()
                    .expect("valid AES prefix"),
            )
            .map_err(vm_err)?;
        let mut blocks = Vec::with_capacity(count);
        for _ in 0..count {
            let explicit_nonce: U8 = vm.alloc().map_err(vm_err)?;
            let counter: U8 = vm.alloc().map_err(vm_err)?;
            vm.mark_public(explicit_nonce).map_err(vm_err)?;
            vm.mark_public(counter).map_err(vm_err)?;
            let output = vm
                .call(
                    Call::builder(SPLIT.block.clone())
                        .arg(prefix)
                        .arg(explicit_nonce)
                        .arg(counter)
                        .build()
                        .expect("valid AES suffix"),
                )
                .map_err(vm_err)?;
            blocks.push(CtrBlock {
                explicit_nonce,
                counter,
                output,
            });
        }
        Ok(blocks)
    }
}

struct Split {
    prefix: Arc<Circuit>,
    block: Arc<Circuit>,
}

fn copy_gate(builder: &mut CircuitBuilder, wires: &mut [Option<Node<Feed>>], gate: &Gate) {
    let x = wires[gate.x().id()].unwrap();
    let y = gate.y().map(|w| wires[w.id()].unwrap());
    wires[gate.z().id()] = Some(match gate.gate_type() {
        GateType::And => builder.add_and_gate(x, y.unwrap()),
        GateType::Xor => builder.add_xor_gate(x, y.unwrap()),
        GateType::Inv => builder.add_inv_gate(x),
        GateType::Id => builder.add_id_gate(x),
    });
}

static SPLIT: LazyLock<Split> = LazyLock::new(|| {
    const KEY_BITS: usize = 176 * 8;
    const IV_END: usize = KEY_BITS + 32;
    let aes = &*AES128_POST_KS;
    assert_eq!(aes.inputs(), 0..KEY_BITS + 128);
    // Per-block bytes in IV || explicit nonce || counter. The rest of the
    // nonce and counter are fixed to zero for this profile only.
    let variable =
        (KEY_BITS + 11 * 8..KEY_BITS + 12 * 8).chain(KEY_BITS + 15 * 8..KEY_BITS + 16 * 8);
    let mut changes = vec![false; aes.feed_count()];
    let mut boundary = vec![false; aes.feed_count()];
    let mut prefix = CircuitBuilder::new();
    let mut wire = vec![None; aes.feed_count()];
    for w in &mut wire[..IV_END] {
        *w = Some(prefix.add_input());
    }
    wire[IV_END..aes.inputs().end].fill(Some(prefix.get_const_zero()));
    for i in variable.clone() {
        changes[i] = true;
        wire[i] = None;
    }
    for gate in aes.gates() {
        let x = gate.x().id();
        let y = gate.y().map(|w| w.id()).unwrap_or(x);
        if changes[x] || changes[y] {
            changes[gate.z().id()] = true;
            boundary[x] |= !changes[x];
            boundary[y] |= !changes[y];
        } else {
            copy_gate(&mut prefix, &mut wire, gate);
        }
    }
    // Preserve deterministic feed order on both peers. MPZ arrays consist of
    // whole bytes. Pad with unused identity wires, never decoded or revealed.
    let mut block = CircuitBuilder::new();
    let padding = wire[0].unwrap();
    let mut count = 0;
    for (i, &crosses) in boundary.iter().enumerate() {
        if crosses {
            let out = prefix.add_id_gate(wire[i].unwrap());
            prefix.add_output(out);
            wire[i] = Some(block.add_input());
            count += 1;
        }
    }
    assert_eq!(count, 1436);
    for _ in count..180 * 8 {
        let out = prefix.add_id_gate(padding);
        prefix.add_output(out);
        block.add_input();
    }
    for i in variable {
        wire[i] = Some(block.add_input());
    }
    for gate in aes.gates() {
        if changes[gate.z().id()] {
            copy_gate(&mut block, &mut wire, gate);
        }
    }
    for i in aes.outputs() {
        assert!(changes[i]);
        let out = block.add_id_gate(wire[i].unwrap());
        block.add_output(out);
    }
    Split {
        prefix: Arc::new(prefix.build().expect("valid AES prefix")),
        block: Arc::new(block.build().expect("valid AES block")),
    }
});

#[test]
fn shared_prefix_matches_pinned_aes_and_rustcrypto() {
    use ::aes::{
        Aes128,
        cipher::{BlockEncrypt, KeyInit},
    };
    use mpz_circuits::{AES128_KS, evaluate};
    assert_eq!(SPLIT.prefix.and_count(), 704);
    assert_eq!(SPLIT.block.and_count(), 4416);
    assert_eq!(
        SPLIT.prefix.and_count() + SPLIT.block.and_count(),
        AES128_POST_KS.and_count()
    );
    let mut rand = 0x226f_18d5u32;
    let mut byte = || {
        rand ^= rand << 13;
        rand ^= rand >> 17;
        rand ^= rand << 5;
        rand as u8
    };
    for i in 0..64 {
        let key: [u8; 16] = std::array::from_fn(|_| byte());
        let iv: [u8; 4] = std::array::from_fn(|_| byte());
        let cipher = Aes128::new(&key.into());
        let ks: [u8; 176] = evaluate!(AES128_KS, key).unwrap();
        let shared: [u8; 180] = evaluate!(SPLIT.prefix, ks, iv).unwrap();
        for (record, counter) in [
            (0u8, 1u8),
            (255, 1),
            (0, 2),
            (1, 3),
            (255, 255),
            (i, byte()),
        ] {
            let mut input = [0u8; 16];
            input[..4].copy_from_slice(&iv);
            input[11] = record;
            input[15] = counter;
            let actual: [u8; 16] = evaluate!(SPLIT.block, shared, record, counter).unwrap();
            let full: [u8; 16] = evaluate!(AES128_POST_KS, ks, input).unwrap();
            let mut expected = input.into();
            cipher.encrypt_block(&mut expected);
            assert_eq!(full, actual);
            assert_eq!(&actual[..], &expected[..]);
        }
    }
}
