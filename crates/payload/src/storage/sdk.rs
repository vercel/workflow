//! Host-only codec for shipping SDK frames. The asymmetric `encp` format
//! is distinct from both same-run `encr` and the experimental hybrid format.
use super::{Codec, Compression, decompress, open_body, seal};
use crate::{MAX_BYTES, Payload, devalue};
use aes_gcm::{Aes256Gcm, KeyInit};
use anyhow::{Context, Result, ensure};
use hkdf::Hkdf;
use sha2::Sha256;
use std::borrow::Cow;
use x25519_dalek::{PublicKey, SharedSecret, StaticSecret};
use zeroize::Zeroizing;

mod failure;

fn hook_cipher(
    shared: SharedSecret,
    sender: &PublicKey,
    recipient: &PublicKey,
) -> Result<Aes256Gcm> {
    ensure!(shared.was_contributory(), "invalid hook encryption key");
    let mut content = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(None, shared.as_bytes())
        .expand_multi_info(
            &[
                b"workflow/encp/aes256gcm/v1",
                sender.as_bytes(),
                recipient.as_bytes(),
            ],
            &mut *content,
        )
        .expect("fixed-size HKDF output");
    Ok(Aes256Gcm::new((&*content).into()))
}

pub struct SdkCodec {
    storage: Codec,
    recipient: Option<StaticSecret>,
}

impl SdkCodec {
    pub fn new(key: Option<&[u8; 32]>) -> Self {
        let recipient = key.map(|key| {
            let mut secret = Zeroizing::new([0; 32]);
            Hkdf::<Sha256>::new(None, key)
                .expand(b"workflow/encp/x25519/v1", &mut *secret)
                .expect("fixed-size HKDF output");
            StaticSecret::from(*secret)
        });
        Self {
            storage: Codec::new(Compression::None, key),
            recipient,
        }
    }

    /// Only the writer needs the original deployment's decode capabilities.
    pub fn with_compression(mut self, compression: Compression) -> Self {
        self.storage.compression = compression;
        self
    }

    pub fn encrypted(&self) -> bool {
        self.storage.encrypted()
    }

    /// Publish only the recipient, never the symmetric key, with run creation.
    pub fn hook_public_key(&self) -> Option<[u8; 32]> {
        self.recipient
            .as_ref()
            .map(|key| PublicKey::from(key).to_bytes())
    }

    /// Preserve every argument and require the SDK envelope for step inputs.
    pub fn decode(&self, bytes: &[u8], invocation: bool) -> Result<Payload> {
        devalue::decode_live(&self.storage.unwrap(bytes)?, invocation)
    }

    /// Same-run writes use the SDK argument vector and value envelopes.
    /// Sealed hook receipts remain a separate read path.
    pub fn encode(&self, value: &Payload, invocation: bool) -> Result<Vec<u8>> {
        self.storage.wrap(if invocation {
            devalue::encode_invocation(value)?
        } else {
            devalue::encode_live(value)?
        })
    }

    /// Encode once per logical resume. A retry reuses the entire sealed
    /// frame, including its ephemeral sender key and nonce.
    pub fn seal_hook(
        value: &Payload,
        recipient: [u8; 32],
        compression: Compression,
    ) -> Result<Vec<u8>> {
        let mut bytes = Zeroizing::new([0; 32]);
        getrandom::fill(&mut *bytes)
            .map_err(|_| anyhow::anyhow!("hook sender key generation failed"))?;
        let secret = StaticSecret::from(*bytes);
        let sender = PublicKey::from(&secret);
        let recipient = PublicKey::from(recipient);
        let cipher = hook_cipher(secret.diffie_hellman(&recipient), &sender, &recipient)?;
        let frame = Codec::new(compression, None).compress(devalue::encode_live(value)?)?;
        let mut header = [0; 36];
        header[..4].copy_from_slice(b"encp");
        header[4..].copy_from_slice(sender.as_bytes());
        seal(&cipher, &header, frame, &[])
    }

    /// An external hook sender may have only the recipient's public key.
    /// Local World hook writes use the shipping sealed box without extra AAD.
    pub fn decode_hook(&self, bytes: &[u8]) -> Result<Payload> {
        let Some(body) = bytes.strip_prefix(b"encp") else {
            return self.decode(bytes, false);
        };
        let secret = self
            .recipient
            .as_ref()
            .context("missing hook recipient key")?;
        ensure!(
            (60..=MAX_BYTES + 60).contains(&body.len()),
            "invalid sealed hook length"
        );
        let (sender, encrypted) = body.split_at(32);
        let sender = PublicKey::from(<[u8; 32]>::try_from(sender)?);
        let recipient = PublicKey::from(secret);
        let cipher = hook_cipher(secret.diffie_hellman(&sender), &sender, &recipient)?;
        let plain = open_body(&cipher, encrypted, &[])?;
        devalue::decode_live(&decompress(Cow::Owned(plain))?, false)
    }
}
