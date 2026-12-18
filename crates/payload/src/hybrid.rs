//! Experimental, opt-in cross-run encryption. These identifiers belong to the
//! prototype, not the production SDK. Never reinterpret `encp` or `encr`.
use anyhow::{Context as _, Result, ensure};
use hkdf::Hkdf;
use hpke::{
    Deserializable, Kem, OpModeR, OpModeS, Serializable, aead::AesGcm256, kdf::HkdfSha256,
    kem::XWingRejectNonContrib as Hybrid,
};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::MAX_BYTES;

// Each version pins the entire HPKE profile, including its key derivation.
const PUBLIC: &[u8; 4] = b"wpk1";
const SEALED: &[u8; 4] = b"wph1";
const INFO: &[u8] = b"workflow/wph1/hpke-base";
type Encapsulation = <Hybrid as Kem>::EncappedKey;

/// The reader supplies these from trusted routing metadata, not the envelope.
pub struct Context<'a> {
    pub project: &'a str,
    pub run: &'a str,
    pub purpose: &'a str,
}

impl Context<'_> {
    fn aad(&self) -> Result<Vec<u8>> {
        let mut bytes = SEALED.to_vec();
        for field in [self.project, self.run, self.purpose] {
            ensure!(!field.is_empty(), "missing recipient context");
            bytes.extend_from_slice(&u32::try_from(field.len())?.to_be_bytes());
            bytes.extend_from_slice(field.as_bytes());
        }
        Ok(bytes)
    }
}

/// A cross-run writer only receives this capability, from a trusted directory.
pub struct SealTarget(<Hybrid as Kem>::PublicKey);

impl SealTarget {
    pub fn from_bytes(descriptor: &[u8]) -> Result<Self> {
        let key = descriptor
            .strip_prefix(PUBLIC)
            .context("unsupported recipient key")?;
        Ok(Self(<Hybrid as Kem>::PublicKey::from_bytes(key)?))
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        [PUBLIC.as_slice(), &self.0.to_bytes()].concat()
    }

    /// One fresh encapsulation per message. HPKE manages the key and nonce.
    pub fn seal(&self, context: &Context<'_>, frame: &[u8]) -> Result<Vec<u8>> {
        ensure!(frame.len() <= MAX_BYTES, "payload too large");
        let (enc, ciphertext) = hpke::single_shot_seal::<AesGcm256, HkdfSha256, Hybrid>(
            &OpModeS::Base,
            &self.0,
            INFO,
            frame,
            &context.aad()?,
        )?;
        Ok([SEALED.as_slice(), &enc.to_bytes(), &ciphertext].concat())
    }
}

/// The owning host can regenerate its private key after a restart.
pub struct Recipient {
    private: <Hybrid as Kem>::PrivateKey,
    pub target: SealTarget,
}

impl Recipient {
    pub fn derive(run_key: &[u8; 32]) -> Self {
        let mut ikm = Zeroizing::new([0u8; 32]);
        Hkdf::<Sha256>::new(None, run_key)
            .expand(b"workflow/wph1/recipient", &mut *ikm)
            .expect("fixed-size HKDF output");
        let (private, public) = Hybrid::derive_keypair(&*ikm);
        Self {
            private,
            target: SealTarget(public),
        }
    }

    pub fn open(&self, context: &Context<'_>, bytes: &[u8]) -> Result<Vec<u8>> {
        let body = bytes
            .strip_prefix(SEALED)
            .context("unsupported sealed envelope")?;
        let overhead = Encapsulation::size() + 16;
        ensure!(
            (overhead..=MAX_BYTES + overhead).contains(&body.len()),
            "invalid sealed length"
        );
        let (enc, ciphertext) = body.split_at(Encapsulation::size());
        let enc = Encapsulation::from_bytes(enc)?;
        hpke::single_shot_open::<AesGcm256, HkdfSha256, Hybrid>(
            &OpModeR::Base,
            &self.private,
            &enc,
            INFO,
            ciphertext,
            &context.aad()?,
        )
        .map_err(|_| anyhow::anyhow!("sealed payload authentication failed"))
    }
}
