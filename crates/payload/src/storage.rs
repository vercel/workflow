//! Host-only framing. Randomness, compression and encryption stay out of the
//! replay engine and its WASM artifact.
use std::{
    borrow::Cow,
    io::{Cursor, Read, Write},
};

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload as Message},
};
use anyhow::{Context, Result, ensure};
use flate2::{read::GzDecoder, write::GzEncoder};
use hkdf::Hkdf;
use serde::Deserialize;
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::{Format, MAX_BYTES, Payload, Shape};

#[cfg(feature = "sdk")]
mod sdk;
#[cfg(feature = "sdk")]
pub use sdk::SdkCodec;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Compression {
    #[default]
    None,
    Gzip,
    Zstd,
}

#[derive(Default)]
pub struct Codec {
    compression: Compression,
    cipher: Option<Aes256Gcm>,
    checkpoint: Option<Aes256Gcm>,
    opaque: Option<String>,
    format: Format,
}

impl Codec {
    pub fn new(compression: Compression, key: Option<&[u8; 32]>) -> Self {
        Self {
            compression,
            cipher: key.map(|key| Aes256Gcm::new(key.into())),
            checkpoint: key.map(|key| {
                let mut subkey = Zeroizing::new([0u8; 32]);
                Hkdf::<Sha256>::new(None, key)
                    .expand(b"workflow-sdk/checkpoint/v1/aes-256-gcm", subkey.as_mut())
                    .expect("32 bytes fit HKDF-SHA256");
                Aes256Gcm::new((&*subkey).into())
            }),
            opaque: None,
            format: Format::Devl,
        }
    }

    pub fn encrypted(&self) -> bool {
        self.cipher.is_some()
    }

    pub fn with_format(mut self, format: Format) -> Self {
        self.format = format;
        self.opaque = None;
        self
    }

    pub fn payload_format(&self) -> Format {
        self.format
    }

    /// Pin a host-owned wire format for this run, including when the marker
    /// is `devl` but the frame needs the JavaScript class registry.
    pub fn with_opaque(mut self, format: &str) -> Result<Self> {
        ensure!(
            format.len() == 4
                && format
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                && !matches!(format, "gzip" | "zstd")
                && !format.starts_with("enc")
                && !format.starts_with("wp"),
            "invalid or reserved payload format"
        );
        self.opaque = Some(format.into());
        self.format = Format::Devl;
        Ok(self)
    }

    pub fn opaque_format(&self) -> Option<&str> {
        self.opaque.as_deref()
    }

    fn format(&self, shape: Shape) -> Option<&str> {
        self.opaque_format().filter(|_| shape != Shape::Failure)
    }

    pub fn encode(&self, value: &Payload, shape: Shape) -> Result<Vec<u8>> {
        let frame = if let Some(format) = self.format(shape) {
            let bytes = value.bytes()?;
            ensure!(
                bytes.starts_with(format.as_bytes()),
                "unexpected payload format"
            );
            bytes.to_vec()
        } else {
            self.format.encode(value, shape)?
        };
        self.wrap(frame)
    }

    fn compress(&self, mut frame: Vec<u8>) -> Result<Vec<u8>> {
        if frame.len() >= 1024 && !matches!(self.compression, Compression::None) {
            let compressed = match self.compression {
                Compression::Gzip => {
                    let mut gzip = GzEncoder::new(b"gzip".to_vec(), flate2::Compression::default());
                    gzip.write_all(&frame)?;
                    gzip.finish()?
                }
                Compression::Zstd => {
                    let mut bytes = b"zstd".to_vec();
                    zstd::stream::copy_encode(frame.as_slice(), &mut bytes, 3)?;
                    bytes
                }
                Compression::None => unreachable!(),
            };
            // Match the SDK's minimum savings including the four-byte prefix.
            if compressed.len() * 100 < frame.len() * 95 {
                frame = compressed;
            }
        }
        Ok(frame)
    }

    fn wrap(&self, frame: Vec<u8>) -> Result<Vec<u8>> {
        let frame = self.compress(frame)?;
        match &self.cipher {
            Some(cipher) => seal(cipher, b"encr", frame, &[]),
            None => Ok(frame),
        }
    }

    /// The host supplies the exact outer metadata bytes, including its
    /// cursor. Neither the opaque runtime image nor its key enters replay.
    pub fn seal_checkpoint(&self, run: &str, metadata: &[u8], bytes: &[u8]) -> Result<Vec<u8>> {
        let cipher = self
            .checkpoint
            .as_ref()
            .context("checkpoint requires a run key")?;
        ensure!(bytes.len() <= MAX_BYTES - 4, "checkpoint too large");
        // An uncompressed image can itself begin with `gzip` or `zstd`.
        let mut raw = Vec::with_capacity(bytes.len() + 4);
        raw.extend_from_slice(b"raw1");
        raw.extend_from_slice(bytes);
        seal(
            cipher,
            b"wpc1",
            self.compress(raw)?,
            &checkpoint_aad(run, metadata)?,
        )
    }

    pub fn open_checkpoint(&self, run: &str, metadata: &[u8], bytes: &[u8]) -> Result<Vec<u8>> {
        let cipher = self
            .checkpoint
            .as_ref()
            .context("checkpoint requires a run key")?;
        let plain = open(cipher, b"wpc1", bytes, &checkpoint_aad(run, metadata)?)?;
        let mut raw = decompress(Cow::Owned(plain))?.into_owned();
        ensure!(raw.starts_with(b"raw1"), "invalid checkpoint encoding");
        raw.drain(..4);
        Ok(raw)
    }

    pub fn decode(&self, bytes: &[u8], shape: Shape) -> Result<Payload> {
        let raw = self.unwrap(bytes)?;
        if let Some(format) = self.format(shape) {
            ensure!(
                raw.starts_with(format.as_bytes()),
                "unexpected payload format"
            );
            Payload::frame(raw.into_owned())
        } else {
            self.format.decode(&raw, shape)
        }
    }

    fn unwrap<'a>(&self, bytes: &'a [u8]) -> Result<Cow<'a, [u8]>> {
        ensure!(bytes.len() <= MAX_BYTES + 32, "payload too large");
        let frame = if let Some(cipher) = &self.cipher {
            Cow::Owned(open(cipher, b"encr", bytes, &[])?)
        } else {
            ensure!(!bytes.starts_with(b"encr"), "missing payload key");
            Cow::Borrowed(bytes)
        };
        decompress(frame)
    }
}

fn checkpoint_aad(run: &str, metadata: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        !run.is_empty() && run.len() <= 4096 && metadata.len() <= 65536,
        "invalid checkpoint context"
    );
    let mut aad = b"wpc1".to_vec();
    aad.extend_from_slice(&(run.len() as u32).to_be_bytes());
    aad.extend_from_slice(run.as_bytes());
    aad.extend_from_slice(metadata);
    Ok(aad)
}

fn seal(cipher: &Aes256Gcm, marker: &[u8; 4], mut frame: Vec<u8>, aad: &[u8]) -> Result<Vec<u8>> {
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|_| anyhow::anyhow!("nonce generation failed"))?;
    let encrypted = cipher
        .encrypt(&nonce.into(), Message { msg: &frame, aad })
        .map_err(|_| anyhow::anyhow!("payload encryption failed"))?;
    frame.clear();
    frame.extend_from_slice(marker);
    frame.extend_from_slice(&nonce);
    frame.extend(encrypted);
    Ok(frame)
}

fn open(cipher: &Aes256Gcm, marker: &[u8; 4], bytes: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    ensure!(bytes.len() <= MAX_BYTES + 32, "payload too large");
    let body = bytes
        .strip_prefix(marker)
        .context("expected encrypted payload")?;
    open_body(cipher, body, aad)
}

fn open_body(cipher: &Aes256Gcm, body: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    ensure!(body.len() >= 28, "truncated encrypted payload");
    let nonce: [u8; 12] = body[..12].try_into()?;
    cipher
        .decrypt(
            &nonce.into(),
            Message {
                msg: &body[12..],
                aad,
            },
        )
        .map_err(|_| anyhow::anyhow!("payload authentication failed"))
}

fn decompress(frame: Cow<'_, [u8]>) -> Result<Cow<'_, [u8]>> {
    ensure!(frame.len() <= MAX_BYTES, "payload too large");
    if let Some(data) = frame.strip_prefix(b"gzip") {
        Ok(Cow::Owned(inflate(GzDecoder::new(data))?))
    } else if let Some(data) = frame.strip_prefix(b"zstd") {
        let mut reader = zstd::stream::Decoder::with_buffer(Cursor::new(data))?;
        reader.window_log_max(24)?;
        Ok(Cow::Owned(inflate(reader)?))
    } else {
        Ok(frame)
    }
}

fn inflate(reader: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MAX_BYTES, "inflated payload too large");
    Ok(bytes)
}
