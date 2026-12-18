#![cfg(feature = "sdk")]

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use workflow_sdk_payload::storage::SdkCodec;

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
