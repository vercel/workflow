#![cfg(feature = "sdk")]

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use workflow_sdk_payload::{
    Payload,
    storage::{Compression, SdkCodec},
};

#[test]
fn errors_compare_without_stacks_and_require_an_error_at_each_level() {
    let codec = SdkCodec::new(None);
    let frame = br#"devl[["FatalError",1],{"message":2,"stack":3,"cause":4},"declined","host frame",["Error",5],{"name":6,"message":7},"ValidationError","invalid"]"#;
    let error = codec.decode_failure(frame).unwrap();
    assert_eq!(
        error.value().unwrap(),
        json!({"name":"FatalError","message":"declined",
        "cause":{"name":"ValidationError","message":"invalid"}})
    );
    assert_eq!(
        codec
            .decode_failure(&codec.encode_failure(&error).unwrap())
            .unwrap(),
        error
    );
    for unsupported in [
        br#"devl[{"message":1,"name":2},"failure","Error"]"#.as_slice(),
        br#"devl[["TypeError",1],{"message":2,"cause":3},"failure",42]"#,
        br#"devl[["AggregateError",1],{"message":2,"errors":3},"failure",[]]"#,
    ] {
        assert!(codec.decode_failure(unsupported).is_err());
    }
    let extra = Payload::new(json!({"name":"Error","message":"failed","stack":"host"})).unwrap();
    assert!(codec.encode_failure(&extra).is_err());
}

#[test]
fn retry_deadlines_survive_nested_exhaustion_but_malformed_dates_are_rejected() {
    let codec = SdkCodec::new(None);
    let source = br#"devl[["FatalError",1],{"message":2,"cause":3},"exhausted",["RetryableError",4],{"message":5,"retryAfter":6},"unavailable",1800000000123]"#;
    let decoded = codec.decode_failure(source).unwrap();
    assert_eq!(
        decoded.value().unwrap()["cause"],
        json!({"name":"RetryableError","message":"unavailable","retryAfter":1800000000123_i64})
    );
    assert_eq!(codec.encode_failure(&decoded).unwrap(), source);
    for deadline in [
        json!("tomorrow"),
        json!(-1),
        json!(8_640_000_000_000_001_i64),
    ] {
        let invalid =
            Payload::new(json!({"name":"RetryableError","message":"bad","retryAfter":deadline}))
                .unwrap();
        assert!(codec.encode_failure(&invalid).is_err());
    }
}

#[test]
fn compressed_failures_are_authenticated_and_compare_after_decryption() {
    let error = Payload::new(json!({"name":"FatalError","message":"secret".repeat(1024)})).unwrap();
    for compression in [Compression::Gzip, Compression::Zstd] {
        let codec = SdkCodec::new(Some(&[1; 32])).with_compression(compression);
        let a = codec.encode_failure(&error).unwrap();
        let b = codec.encode_failure(&error).unwrap();
        assert!(a.starts_with(b"encr") && a.len() < 512);
        assert_ne!(a, b);
        assert_eq!(codec.decode_failure(&a).unwrap(), error);
        assert_eq!(codec.decode_failure(&b).unwrap(), error);
        assert!(SdkCodec::new(Some(&[2; 32])).decode_failure(&a).is_err());
    }
}

#[test]
fn sealed_resumes_are_randomized_and_compressed_for_the_recipient() {
    let receiver = SdkCodec::new(Some(&[4; 32]));
    let recipient = receiver.hook_public_key().unwrap();
    let value = Payload::new(json!({"review":"approved".repeat(1024)})).unwrap();
    for compression in [Compression::None, Compression::Gzip, Compression::Zstd] {
        let first = SdkCodec::seal_hook(&value, recipient, compression).unwrap();
        let second = SdkCodec::seal_hook(&value, recipient, compression).unwrap();
        assert!(first.starts_with(b"encp"));
        assert_ne!(&first[4..36], &second[4..36]);
        assert_eq!(receiver.decode_hook(&first).unwrap(), value);
        assert!(SdkCodec::new(Some(&[5; 32])).decode_hook(&first).is_err());
        if !matches!(compression, Compression::None) {
            assert!(first.len() < 512);
        }
    }
    assert!(SdkCodec::seal_hook(&value, [0; 32], Compression::None).is_err());
}

#[test]
fn opens_a_shipping_sealed_hook_only_with_the_recipient_key() {
    // Captured from resumeHook on an encrypted TypeScript Local World run.
    let frame = STANDARD.decode("ZW5jcPMmOz+uhu/zTmCv4sxxGD2LKIC15QOsZG3wiwrLAW9PnzaKSMKroXYcilKXF4e3bQ9naD2BvsjPYFILp0wtW5XFcEcDoDYetifvVhuMvD1idkgGo8GYAxnA2S/fa6nZszyI/BGwheED").unwrap();
    let key = std::array::from_fn(|i| i as u8);
    let codec = SdkCodec::new(Some(&key));
    assert_eq!(
        codec.decode_hook(&frame).unwrap().value().unwrap(),
        json!({"approved":true,"reviewer":"ada"})
    );
    assert!(codec.decode(&frame, false).is_err());
    assert!(SdkCodec::new(None).decode_hook(&frame).is_err());
    assert!(SdkCodec::new(Some(&[0; 32])).decode_hook(&frame).is_err());
    assert!(codec.decode_hook(&frame[..63]).is_err());
    let mut corrupt = frame.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    assert!(codec.decode_hook(&corrupt).is_err());
    let mut invalid_sender = frame;
    invalid_sender[4..36].fill(0);
    assert!(codec.decode_hook(&invalid_sender).is_err());
}
