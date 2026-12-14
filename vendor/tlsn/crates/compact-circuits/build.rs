//! Pack the pinned upstream circuits on the build host. Encode nearby input
//! wires relative to their gate's output and all other IDs as signed deltas.
use mpz_circuits_core::{Circuit, GateType};
use std::{env, fs, path::Path};
#[path = "src/unpack.rs"]
mod unpack;

fn pack(name: &str, circuit: &Circuit) {
    let original = bincode::serialize(circuit).unwrap();
    // MPZ bincode 1 stores two ranges and a vector length before the gates,
    // then three counts. Verify this layout by round-tripping the whole circuit.
    let mut metadata = original[..40].to_vec();
    metadata.extend_from_slice(&original[original.len() - 24..]);
    let mut tags = Vec::new();
    // Separate the uncommon large deltas from recurring one-byte patterns
    // so that DEFLATE can match longer sequences of nearby wires.
    let mut columns: [Vec<u8>; 5] = std::array::from_fn(|_| Vec::new());
    let mut previous = [0i32; 3];
    for gate in circuit.gates() {
        tags.push(match gate.gate_type() {
            GateType::Xor => 0u8,
            GateType::And => 1,
            GateType::Inv => 2,
            GateType::Id => 3,
        });
        let z = i32::try_from(gate.z().id()).unwrap();
        let ids = [
            Some(gate.x().id()),
            gate.y().map(|y| y.id()),
            Some(gate.z().id()),
        ];
        for (i, id) in ids.into_iter().enumerate() {
            let Some(id) = id else { continue };
            let id = i32::try_from(id).unwrap();
            let delta = id - previous[i];
            previous[i] = id;
            let zigzag = ((delta << 1) ^ (delta >> 31)) as u32;
            let distance = (z - id) as u32;
            let mut value = zigzag;
            let mut column = i;
            if i < 2 {
                if (1..=unpack::NEAR).contains(&distance) {
                    columns[i].push((distance - 1) as u8);
                    continue;
                }
                columns[i].push(unpack::NEAR as u8);
                column = i + 3;
            }
            while value >= 128 {
                columns[column].push(value as u8 | 128);
                value >>= 7;
            }
            columns[column].push(value as u8);
        }
    }
    let data = bincode::serialize(&(metadata, tags, columns)).unwrap();
    let packed = miniz_oxide::deflate::compress_to_vec(&data, 9);
    let restored = bincode::serialize(&unpack::circuit(&packed)).unwrap();
    assert!(
        restored == original,
        "MPZ circuit {name} failed byte comparison"
    );
    fs::write(
        Path::new(&env::var_os("OUT_DIR").unwrap()).join(name),
        packed,
    )
    .unwrap();
}
include!("src/circuits.rs");

fn main() {
    if env::var("CARGO_CFG_TARGET_ARCH").unwrap() != "wasm32" {
        return;
    }
    macro_rules! circuit {
        ($feature:literal, $name:ident) => {
            #[cfg(feature = $feature)]
            pack(stringify!($name), &mpz_circuits_data::$name);
        };
    }
    circuits!();
}
