//! Specialize the pinned first compression of HMAC for the two TLS key lengths.
//! Only the SHA-256 IV, the mask, and the zero padding are constants. The key
//! remains a VM input. No intermediate state is decoded here.
use crate::{
    PrfError,
    hmac::{IPAD, OPAD},
};
use mpz_circuits::{Circuit, CircuitBuilder, GateType, SHA256_COMPRESS};
use mpz_hash::sha256::Sha256;
use mpz_vm_core::{
    Call, CallableExt, Vm,
    memory::{
        Array, Vector,
        binary::{Binary, U8, U32},
    },
};
use std::sync::{Arc, LazyLock};

const IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

static PMS_INNER: LazyLock<Arc<Circuit>> = LazyLock::new(|| build(32, IPAD));
static PMS_OUTER: LazyLock<Arc<Circuit>> = LazyLock::new(|| build(32, OPAD));
static MS_INNER: LazyLock<Arc<Circuit>> = LazyLock::new(|| build(48, IPAD));
static MS_OUTER: LazyLock<Arc<Circuit>> = LazyLock::new(|| build(48, OPAD));

fn build(key_len: usize, mask: [u8; 64]) -> Arc<Circuit> {
    let full = &*SHA256_COMPRESS;
    assert_eq!(full.inputs(), 0..768);
    let mut builder = CircuitBuilder::new();
    let zero = builder.get_const_zero();
    let one = builder.get_const_one();
    let mut wires = vec![None; full.feed_count()];
    for (i, slot) in wires[..512].iter_mut().enumerate() {
        let bit = if i < 8 * key_len {
            builder.add_input()
        } else {
            zero
        };
        *slot = Some(if mask[i / 8] >> (i % 8) & 1 == 1 {
            builder.add_inv_gate(bit)
        } else {
            bit
        });
    }
    for (i, slot) in wires[512..768].iter_mut().enumerate() {
        *slot = Some(if IV[i / 32] >> (i % 32) & 1 == 1 {
            one
        } else {
            zero
        });
    }
    // CircuitBuilder simplifies gates with constant inputs. Each output gets
    // a separate feed, preserving the little-endian state word layout.
    for gate in full.gates() {
        let x = wires[gate.x().id()].unwrap();
        let y = gate.y().map(|n| wires[n.id()].unwrap());
        wires[gate.z().id()] = Some(match gate.gate_type() {
            GateType::And => builder.add_and_gate(x, y.unwrap()),
            GateType::Xor => builder.add_xor_gate(x, y.unwrap()),
            GateType::Inv => builder.add_inv_gate(x),
            GateType::Id => builder.add_id_gate(x),
        });
    }
    for wire in &wires[full.outputs()] {
        let output = builder.add_id_gate(wire.unwrap());
        builder.add_output(output);
    }
    Arc::new(builder.build().expect("valid HMAC key pad"))
}

pub(super) fn partial(
    vm: &mut dyn Vm<Binary>,
    key: Vector<U8>,
    mask: [u8; 64],
) -> Result<Sha256, PrfError> {
    let circuit = match (key.len(), mask) {
        (32, IPAD) => &*PMS_INNER,
        (32, OPAD) => &*PMS_OUTER,
        (48, IPAD) => &*MS_INNER,
        (48, OPAD) => &*MS_OUTER,
        _ => return Err(PrfError::config("unexpected TLS HMAC key pad")),
    };
    let call = Call::builder(circuit.clone())
        .arg(key)
        .build()
        .map_err(PrfError::vm)?;
    let state: Array<U32, 8> = vm.call(call).map_err(PrfError::vm)?;
    Ok(Sha256::new_from_state(state, 1))
}

#[test]
fn pads_match_reference_compressions() {
    use mpz_circuits::evaluate;
    use rand::{RngCore, SeedableRng, rngs::StdRng};
    let mut rng = StdRng::seed_from_u64(0x84d2d690);
    for (length, mask, circuit) in [
        (32, IPAD, &*PMS_INNER),
        (32, OPAD, &*PMS_OUTER),
        (48, IPAD, &*MS_INNER),
        (48, OPAD, &*MS_OUTER),
    ] {
        assert_eq!(circuit.inputs().len(), length * 8);
        assert_eq!(circuit.outputs().len(), 256);
        assert!(circuit.and_count() < SHA256_COMPRESS.and_count());
        println!(
            "key length {length}, mask {} uses {} ANDs",
            mask[0],
            circuit.and_count()
        );
        for i in 0..32 {
            let mut key = vec![0u8; length];
            match i {
                0 => (),
                1 => key.fill(255),
                _ => rng.fill_bytes(&mut key),
            }
            let mut msg = mask;
            for (b, k) in msg.iter_mut().zip(&key) {
                *b ^= k;
            }
            let mut expected = IV;
            sha2::compress256(&mut expected, &[msg.into()]);
            let pinned: [u32; 8] = evaluate!(SHA256_COMPRESS, msg, IV).unwrap();
            let actual: [u32; 8] = evaluate!(circuit, key).unwrap();
            assert_eq!(expected, pinned);
            assert_eq!(expected, actual);
        }
    }
}
