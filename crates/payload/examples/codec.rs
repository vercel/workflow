//! Native frame costs only: no SQL, guest, or foreign-language bridge.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use std::{hint::black_box, time::Instant};
use workflow_sdk_payload::{
    Payload,
    devalue::Shape,
    storage::{Codec, Compression},
};

fn measure(payload: &Payload, mode: &str, codec: Codec) -> anyhow::Result<()> {
    sample(
        mode,
        payload,
        |value| codec.encode(value, Shape::StepInput),
        |bytes| codec.decode(bytes, Shape::StepInput),
    )
}

fn sample<P: PartialEq + std::fmt::Debug>(
    mode: &str,
    payload: &P,
    encode: impl Fn(&P) -> anyhow::Result<Vec<u8>>,
    decode: impl Fn(&[u8]) -> anyhow::Result<P>,
) -> anyhow::Result<()> {
    let mut samples = Vec::new();
    for round in 0..33 {
        let start = Instant::now();
        let bytes = encode(black_box(payload))?;
        let encode_ns = start.elapsed().as_nanos();
        let start = Instant::now();
        let decoded = decode(black_box(&bytes))?;
        let decode_ns = start.elapsed().as_nanos();
        assert_eq!(&decoded, payload);
        if round >= 3 {
            samples.push(json!({"bytes":bytes.len(),"encode_ns":encode_ns,"decode_ns":decode_ns}));
        }
    }
    println!("{}", json!({"mode":mode,"samples":samples}));
    Ok(())
}

#[cfg(feature = "hybrid")]
fn measure_hybrid(key: &[u8; 32], frame: &[u8]) -> anyhow::Result<()> {
    use workflow_sdk_payload::hybrid::{Context, Recipient, SealTarget};
    let context = Context {
        project: "orders",
        run: "run-1",
        purpose: "hook/review",
    };
    let owner = Recipient::derive(key);
    let target = SealTarget::from_bytes(&owner.target.to_bytes())?;
    sample(
        "opaque/hybrid",
        &frame.to_vec(),
        |value| target.seal(&context, value),
        |bytes| owner.open(&context, bytes),
    )
}

fn main() -> anyhow::Result<()> {
    let mut key = [0; 32];
    getrandom::fill(&mut key).unwrap();
    let mut binary = vec![0u8; 64 * 1024];
    getrandom::fill(&mut binary).unwrap();
    // A CBOR byte string with a 32-bit, big-endian length of 65,536.
    let frame = [b"cbor\x5a\x00\x01\x00\x00".as_slice(), &binary].concat();
    #[cfg(feature = "hybrid")]
    measure_hybrid(&key, &frame)?;
    measure(
        &Payload::frame(frame)?,
        "opaque/aes",
        Codec::new(Compression::None, Some(&key)).with_opaque("cbor")?,
    )?;
    let payloads = [
        (
            "text",
            Payload::new(json!({"name":"report", "text":"invoice detail: ".repeat(4096)}))?,
        ),
        (
            "binary",
            Payload::new(json!({"$workflow":"bytes", "value":STANDARD.encode(binary)}))?,
        ),
    ];
    for (name, value) in payloads {
        for (mode, compression) in [
            ("plain", Compression::None),
            ("gzip", Compression::Gzip),
            ("zstd", Compression::Zstd),
        ] {
            measure(
                &value,
                &format!("{name}/{mode}"),
                Codec::new(compression, None),
            )?;
            measure(
                &value,
                &format!("{name}/{mode}+aes"),
                Codec::new(compression, Some(&key)),
            )?;
        }
    }
    Ok(())
}
