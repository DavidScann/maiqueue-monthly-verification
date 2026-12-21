use mpz_circuits_core::Circuit;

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
    let (mut original, tags, columns): (Vec<u8>, &[u8], [&[u8]; 3]) =
        bincode::deserialize(&data).unwrap();
    let mut columns = columns.map(|column| column.iter());
    let mut previous = [0i32; 3];
    // Preserve the original input/output ranges, gate count and trailing counts.
    let counts = original.split_off(40);
    original.reserve(tags.len() * 28 + counts.len());
    for &tag in tags {
        original.extend_from_slice(&u32::from(tag).to_le_bytes());
        for i in 0..3 {
            if i == 1 && tag >= 2 {
                continue;
            }
            previous[i] += delta(read(&mut columns[i]));
            original.extend_from_slice(&(previous[i] as u64).to_le_bytes());
        }
    }
    original.extend_from_slice(&counts);
    bincode::deserialize(&original).unwrap()
}
