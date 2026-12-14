use mpz_circuits_core::Circuit;

// Codes 0..63 refer to input wires 1..64 places behind this output.
// Code 64 reads a signed delta from that input's separate column.
pub const NEAR: u32 = 64;

fn read(column: &mut std::slice::Iter<'_, u8>) -> u32 {
    let mut value = 0u32;
    for shift in (0..32).step_by(7) {
        let byte = *column.next().unwrap();
        value |= u32::from(byte & 127) << shift;
        if byte < 128 {
            return value;
        }
    }
    unreachable!("invalid packed circuit")
}

fn delta(value: u32) -> i32 {
    ((value >> 1) as i32) ^ -((value & 1) as i32)
}

// Only linked, build-checked constants reach this decoder. The wire protocol
// and the upstream Circuit implementation never see the storage format.
pub fn circuit(packed: &[u8]) -> Circuit {
    let data = miniz_oxide::inflate::decompress_to_vec(packed).unwrap();
    let (mut original, tags, columns): (Vec<u8>, &[u8], [&[u8]; 5]) =
        bincode::deserialize(&data).unwrap();
    let mut columns = columns.map(|column| column.iter());
    let mut previous = [0i32; 2];
    let mut output = 0i32;
    // Preserve the original input/output ranges, gate count and trailing counts.
    let counts = original.split_off(40);
    original.reserve(tags.len() * 28 + counts.len());
    for &tag in tags {
        original.extend_from_slice(&u32::from(tag).to_le_bytes());
        output += delta(read(&mut columns[2]));
        let inputs = if tag < 2 { 2 } else { 1 };
        for i in 0..inputs {
            let value = u32::from(*columns[i].next().unwrap());
            previous[i] = if value < NEAR {
                output - 1 - value as i32
            } else {
                previous[i] + delta(read(&mut columns[i + 3]))
            };
            original.extend_from_slice(&(previous[i] as u64).to_le_bytes());
        }
        original.extend_from_slice(&(output as u64).to_le_bytes());
    }
    original.extend_from_slice(&counts);
    assert!(columns.iter().all(|column| column.len() == 0));
    bincode::deserialize(&original).unwrap()
}
