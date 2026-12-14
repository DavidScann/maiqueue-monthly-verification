//! SHA-256 final compression for reduced HMAC with a public W[t] + K[t].
//! Both peers compute the schedule independently from the same inner digest.
//! All processing of the outer state, including the feed-forward, stays in MPC.
use super::schedule::padded;
use mpz_circuits::{
    Circuit, CircuitBuilder, Feed, Node,
    ops::{and, wrapping_add, xor},
};
use std::{
    array::from_fn,
    sync::{Arc, LazyLock},
};

// SHA-256 round constants, FIPS 180-4 section 4.2.2.
const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

// Only rounds 0..8 and 16..64 depend on the inner digest. The words in
// between are the same for every 96-byte outer HMAC message.
pub(super) const SCHEDULE_BYTES: usize = (64 - 8) * 4;

pub(super) fn expand(inner: [u8; 32]) -> [u8; SCHEDULE_BYTES] {
    let mut w = [0u32; 64];
    for (word, bytes) in w.iter_mut().zip(padded(inner).chunks_exact(4)) {
        *word = u32::from_be_bytes(bytes.try_into().unwrap());
    }
    for t in 16..64 {
        let x = w[t - 15];
        let y = w[t - 2];
        let s0 = x.rotate_right(7) ^ x.rotate_right(18) ^ (x >> 3);
        let s1 = y.rotate_right(17) ^ y.rotate_right(19) ^ (y >> 10);
        w[t] = w[t - 16]
            .wrapping_add(s0)
            .wrapping_add(w[t - 7])
            .wrapping_add(s1);
    }
    // Fold the constants only after all W[t] have been expanded. MPZ consumes
    // each 32-bit word least significant bit first.
    let mut out = [0; SCHEDULE_BYTES];
    for (t, bytes) in (0..8).chain(16..64).zip(out.chunks_exact_mut(4)) {
        bytes.copy_from_slice(&w[t].wrapping_add(K[t]).to_le_bytes());
    }
    out
}

type Word = [Node<Feed>; 32];

fn add(builder: &mut CircuitBuilder, x: Word, y: Word) -> Word {
    wrapping_add(builder, &x, &y).try_into().unwrap()
}

fn sigma(builder: &mut CircuitBuilder, x: Word, [a, b, c]: [usize; 3]) -> Word {
    // In LSB-first order rotation to the right reads higher-index inputs.
    from_fn(|i| {
        let ab = builder.add_xor_gate(x[(i + a) % 32], x[(i + b) % 32]);
        builder.add_xor_gate(ab, x[(i + c) % 32])
    })
}

pub(super) static CIRCUIT: LazyLock<Arc<Circuit>> = LazyLock::new(|| {
    let mut builder = CircuitBuilder::new();
    let vm = &mut builder;
    let padding = padded([0; 32]);
    let schedule: [Word; 64] = from_fn(|t| {
        if (8..16).contains(&t) {
            let word = u32::from_be_bytes(padding[t * 4..t * 4 + 4].try_into().unwrap());
            let wk = word.wrapping_add(K[t]);
            from_fn(|i| {
                if wk >> i & 1 == 1 {
                    vm.get_const_one()
                } else {
                    vm.get_const_zero()
                }
            })
        } else {
            from_fn(|_| vm.add_input())
        }
    });
    let initial: [Word; 8] = from_fn(|_| from_fn(|_| vm.add_input()));
    let mut state = initial;
    for wk in schedule {
        let [a, b, c, d, e, f, g, h] = state;
        // Ch(e,f,g) = g ^ (e & (f ^ g)).
        let fg = xor(vm, f, g);
        let select = and(vm, e, fg);
        let ch = xor(vm, g, select);
        let s1 = sigma(vm, e, [6, 11, 25]);
        let t1 = add(vm, h, wk);
        let t1 = add(vm, t1, s1);
        let t1 = add(vm, t1, ch);

        // Maj(a,b,c) = a ^ ((a ^ b) & (a ^ c)).
        let ab = xor(vm, a, b);
        let ac = xor(vm, a, c);
        let flip = and(vm, ab, ac);
        let maj = xor(vm, a, flip);
        let s0 = sigma(vm, a, [2, 13, 22]);
        let t2 = add(vm, s0, maj);
        state = [add(vm, t1, t2), a, b, c, add(vm, d, t1), e, f, g];
    }
    for (original, result) in initial.into_iter().zip(state) {
        let word = add(vm, original, result);
        // Return the eight state words as a big-endian HMAC digest.
        for byte in word.chunks_exact(8).rev() {
            for &bit in byte {
                vm.add_output(bit);
            }
        }
    }
    Arc::new(builder.build().expect("valid SHA-256 compression circuit"))
});

#[test]
fn folded_schedule_matches_rustcrypto_and_pinned_circuit() {
    use crate::state_to_bytes;
    use mpz_circuits::{SHA256_COMPRESS, evaluate};
    use rand::{Rng, SeedableRng, rngs::StdRng};

    assert_eq!(CIRCUIT.inputs().len(), 56 * 32 + 256);
    assert_eq!(CIRCUIT.outputs().len(), 256);
    // Fixed words simplify a few carry gates in the original 16,248 ANDs.
    assert!(CIRCUIT.and_count() < 16_248);
    let mut rng = StdRng::seed_from_u64(0x215f_96ab);
    for case in 0..128 {
        let (inner, state): ([u8; 32], [u32; 8]) = match case {
            0 => ([0; 32], [0; 8]),
            1 => ([255; 32], [u32::MAX; 8]),
            2 => (from_fn(|i| i as u8), from_fn(|i| 1u32 << (4 * i))),
            _ => rng.random(),
        };
        let msg = padded(inner);
        let mut expected = state;
        sha2::compress256(&mut expected, &[msg.into()]);
        let pinned: [u32; 8] = evaluate!(SHA256_COMPRESS, msg, state).unwrap();
        let plan = expand(inner);
        let actual: [u8; 32] = evaluate!(CIRCUIT, plan, state).unwrap();
        assert_eq!(expected, pinned);
        assert_eq!(state_to_bytes(expected), actual);
    }
}
