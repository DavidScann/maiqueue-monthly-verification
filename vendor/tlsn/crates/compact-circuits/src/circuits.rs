macro_rules! circuits {
    () => {
        circuit!("aes", AES128);
        circuit!("aes", AES128_KS);
        circuit!("aes", AES128_POST_KS);
        circuit!("sha2", SHA256_COMPRESS);
        circuit!("blake3", BLAKE3_COMPRESS);
        circuit!("keccak", KECCAK_PERMUTE);
    };
}
