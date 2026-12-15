//! Split only the already-public digest in the reduced HMAC final compression.
//! Each side computes the public inputs independently. The outer state and all
//! of its dependents remain in MPC.
use crate::PrfError;
use mpz_circuits::{Circuit, CircuitBuilder, Gate, GateType, SHA256_COMPRESS};
use mpz_hash::sha256::Sha256;
use mpz_vm_core::{
    Call, CallableExt, Vm,
    memory::{
        Array,
        binary::{Binary, U8},
    },
};
use std::sync::{Arc, LazyLock};

pub(super) type Schedule = Array<U8, 256>;

pub(super) fn outer<const N: usize>(
    vm: &mut dyn Vm<Binary>,
    outer_partial: &Sha256,
    schedule: Array<U8, N>,
    circuit: Arc<Circuit>,
) -> Result<Array<U8, 32>, PrfError> {
    let (state, blocks) = outer_partial
        .state()
        .ok_or_else(|| PrfError::state("missing HMAC outer state"))?;
    if blocks != 1 || !outer_partial.is_empty() {
        return Err(PrfError::state("expected one whole HMAC outer block"));
    }
    let call = Call::builder(circuit)
        .arg(schedule)
        .arg(state)
        .build()
        .map_err(PrfError::vm)?;
    vm.call(call).map_err(PrfError::vm)
}

pub(super) fn circuit() -> Arc<Circuit> {
    SPLIT.circuit.clone()
}

pub(super) fn expand(inner: [u8; 32]) -> [u8; 256] {
    SPLIT.evaluate_public(&padded(inner))
}

pub(super) fn padded(inner: [u8; 32]) -> [u8; 64] {
    let mut msg = [0u8; 64];
    msg[..32].copy_from_slice(&inner);
    msg[32] = 0x80;
    msg[56..].copy_from_slice(&(96u64 * 8).to_be_bytes());
    msg
}

struct Split {
    circuit: Arc<Circuit>,
    public: Vec<Gate>,
    boundary: Vec<usize>,
}

impl Split {
    fn evaluate_public(&self, msg: &[u8; 64]) -> [u8; 256] {
        let mut bits = vec![false; SHA256_COMPRESS.feed_count()];
        for i in 0..512 {
            bits[i] = msg[i / 8] >> (i % 8) & 1 == 1;
        }
        for gate in &self.public {
            let a = bits[gate.x().id()];
            let b = gate.y().map(|x| bits[x.id()]).unwrap_or_default();
            bits[gate.z().id()] = match gate.gate_type() {
                GateType::And => a & b,
                GateType::Xor => a ^ b,
                GateType::Inv => !a,
                GateType::Id => a,
            };
        }
        let mut output = [0u8; 256];
        for (i, &wire) in self.boundary.iter().enumerate() {
            output[i / 8] |= (bits[wire] as u8) << (i % 8);
        }
        output
    }
}

static SPLIT: LazyLock<Split> = LazyLock::new(|| {
    let full = &*SHA256_COMPRESS;
    assert_eq!(full.inputs(), 0..768);
    // Only the first 512 inputs are message bits. A gate is public iff
    // every input is public. Keep the exact wires feeding secret-dependent
    // gates, in deterministic feed order on both sides.
    let mut public = vec![false; full.feed_count()];
    public[..512].fill(true);
    let mut boundary = vec![false; full.feed_count()];
    let mut gates = Vec::new();
    for gate in full.gates() {
        let x = gate.x().id();
        let y = gate.y().map(|w| w.id()).unwrap_or(x);
        if public[x] && public[y] {
            public[gate.z().id()] = true;
            gates.push(*gate);
        } else {
            boundary[x] |= public[x];
            boundary[y] |= public[y];
        }
    }
    let boundary: Vec<_> = boundary
        .iter()
        .enumerate()
        .filter_map(|(i, b)| b.then_some(i))
        .collect();
    assert_eq!(boundary.len(), 2048);
    let mut builder = CircuitBuilder::new();
    let mut wire = vec![None; full.feed_count()];
    for i in boundary.iter().copied().chain(512..768) {
        wire[i] = Some(builder.add_input());
    }
    for gate in full.gates() {
        if public[gate.z().id()] {
            continue;
        }
        let x = wire[gate.x().id()].unwrap();
        let y = gate.y().map(|n| wire[n.id()].unwrap());
        wire[gate.z().id()] = Some(match gate.gate_type() {
            GateType::And => builder.add_and_gate(x, y.unwrap()),
            GateType::Xor => builder.add_xor_gate(x, y.unwrap()),
            GateType::Inv => builder.add_inv_gate(x),
            GateType::Id => builder.add_id_gate(x),
        });
    }
    // Convert the eight little-endian SHA state words into a big-endian digest.
    for word in wire[full.outputs()].chunks_exact(32) {
        for byte in word.chunks_exact(8).rev() {
            for &bit in byte {
                let out = builder.add_id_gate(bit.unwrap());
                builder.add_output(out);
            }
        }
    }
    let circuit = Arc::new(builder.build().unwrap());
    assert_eq!(full.and_count(), 22573);
    assert_eq!(circuit.and_count(), 18109);
    Split {
        circuit,
        public: gates,
        boundary,
    }
});

#[test]
fn public_schedule_matches_rustcrypto_and_pinned_circuit() {
    use crate::state_to_bytes;
    let mut random = 0x6157_71d1_u32;
    let mut next = || {
        random ^= random << 13;
        random ^= random >> 17;
        random ^= random << 5;
        random
    };
    for case in 0..128 {
        let msg = padded(std::array::from_fn(|_| match case {
            0 => 0,
            1 => 255,
            _ => next() as u8,
        }));
        let state: [u32; 8] = std::array::from_fn(|_| next());
        let mut expected = state;
        sha2::compress256(&mut expected, &[msg.into()]);
        let pinned: [u32; 8] = mpz_circuits::evaluate!(SHA256_COMPRESS, msg, state).unwrap();
        let plan = SPLIT.evaluate_public(&msg);
        let actual: [u8; 32] = mpz_circuits::evaluate!(SPLIT.circuit, plan, state).unwrap();
        assert_eq!(expected, pinned);
        assert_eq!(state_to_bytes(expected), actual);
    }
}
