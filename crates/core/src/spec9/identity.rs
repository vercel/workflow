//! Match the SDK's `monotonicFactory(seedrandom(seed))(epoch)` for the
//! first operation. This is a deterministic compatibility sequence only.
use super::ALPHABET;

/// Derive the initial correlation independently of any recorded operation.
/// Later correlations increment the random suffix at the same timestamp.
pub fn first_ulid(
    run: &str,
    workflow: &str,
    deployment: &str,
    epoch: u64,
) -> Result<String, &'static str> {
    if epoch >= 1 << 48 {
        return Err("invalid ULID epoch");
    }
    let mut sequence = Sequence::new(&format!("{run}:{workflow}:{deployment}"));
    let mut id = [0u8; 26];
    for (i, ch) in id[..10].iter_mut().enumerate() {
        *ch = ALPHABET[((epoch >> (45 - i * 5)) & 31) as usize];
    }
    // ulid prepends each new random character.
    for ch in id[10..].iter_mut().rev() {
        *ch = ALPHABET[sequence.digit()];
    }
    Ok(String::from_utf8(id.to_vec()).expect("ASCII ULID"))
}

struct Sequence {
    permutation: [u8; 256],
    i: u8,
    j: u8,
}

impl Sequence {
    fn new(seed: &str) -> Self {
        // seedrandom 3 mixes JS UTF-16 code units into a 256-byte key.
        let mut key = [0u8; 256];
        let mut len = 0;
        let mut smear = 0;
        for (n, unit) in seed.encode_utf16().enumerate() {
            let slot = &mut key[n % 256];
            smear ^= slot.wrapping_mul(19);
            *slot = smear.wrapping_add(unit as u8);
            len = (n + 1).min(256);
        }
        let mut permutation = std::array::from_fn(|i| i as u8);
        let mut j = 0u8;
        for i in 0..256 {
            j = j.wrapping_add(permutation[i]).wrapping_add(key[i % len]);
            permutation.swap(i, j as usize);
        }
        let mut sequence = Self {
            permutation,
            i: 0,
            j: 0,
        };
        for _ in 0..256 {
            sequence.byte();
        }
        sequence
    }

    fn byte(&mut self) -> u8 {
        self.i = self.i.wrapping_add(1);
        let i = self.i as usize;
        self.j = self.j.wrapping_add(self.permutation[i]);
        let j = self.j as usize;
        self.permutation.swap(i, j);
        self.permutation[self.permutation[i].wrapping_add(self.permutation[j]) as usize]
    }

    fn digit(&mut self) -> usize {
        // Only the top five bits select the character, but leading zeroes
        // affect how many bytes the JS 52-bit mantissa consumes per draw.
        let mut bits = 0u64;
        for _ in 0..6 {
            bits = (bits << 8) | u64::from(self.byte());
        }
        let digit = (bits >> 43) as usize;
        let mut next = 0;
        while bits < 1 << 52 {
            bits = (bits + next) << 8;
            next = u64::from(self.byte());
        }
        digit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_sdk_draws_including_wrapped_utf16_seeds() {
        for (name, expected) in [
            (
                "workflow//app//checkout".to_owned(),
                "01ARZ3NDEKXQ1ZNWZEFGFDYBN5",
            ),
            (
                format!("workflow//🧪//{}", "xy".repeat(160)),
                "01ARZ3NDEKKJR4N3VJ9XZK9JYD",
            ),
        ] {
            assert_eq!(
                first_ulid(
                    "wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV",
                    &name,
                    "dpl_local",
                    1_469_922_850_259
                )
                .unwrap(),
                expected
            );
        }
        assert!(first_ulid("r", "w", "d", 1 << 48).is_err());
    }
}
