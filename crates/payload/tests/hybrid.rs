#![cfg(feature = "hybrid")]

use workflow_sdk_payload::hybrid::{Context, Recipient, SealTarget};

const CONTEXT: Context = Context {
    project: "orders",
    run: "run-1",
    purpose: "hook/review",
};
const FRAME: &[u8] = b"cbor\x43\x00\xff\x07";

#[test]
fn only_the_intended_run_can_open_a_sealed_frame() {
    let owner = Recipient::derive(&[1; 32]);
    let public = owner.target.to_bytes();
    let writer = SealTarget::from_bytes(&public).unwrap();
    let sealed = writer.seal(&CONTEXT, FRAME).unwrap();
    assert_ne!(writer.seal(&CONTEXT, FRAME).unwrap(), sealed);
    let restored = Recipient::derive(&[1; 32]);
    assert_eq!(restored.open(&CONTEXT, &sealed).unwrap(), FRAME);
    assert!(Recipient::derive(&[2; 32]).open(&CONTEXT, &sealed).is_err());
    for other in [
        Context {
            project: "other",
            ..CONTEXT
        },
        Context {
            run: "run-2",
            ..CONTEXT
        },
        Context {
            purpose: "stream/review",
            ..CONTEXT
        },
    ] {
        assert!(restored.open(&other, &sealed).is_err());
    }
    for i in [0, 3, 4, 1100, sealed.len() - 1] {
        let mut altered = sealed.clone();
        altered[i] ^= 1;
        assert!(restored.open(&CONTEXT, &altered).is_err());
    }
    for prefix in [b"encp", b"encr", b"wph2"] {
        let mut altered = sealed.clone();
        altered[..4].copy_from_slice(prefix);
        assert!(restored.open(&CONTEXT, &altered).is_err());
    }
    assert!(restored.open(&CONTEXT, &sealed[..32]).is_err());
    assert!(SealTarget::from_bytes(&public[4..]).is_err());
    assert!(SealTarget::from_bytes(&[0; 32]).is_err());
    assert!(SealTarget::from_bytes(&public[..public.len() - 1]).is_err());
}

#[test]
#[ignore = "requires Go 1.26+ with crypto/hpke"]
fn go_hpke_both_directions() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    // Both implementations independently derive a test recipient. Only public
    // descriptors and ciphertext cross the pipe.
    let owner = Recipient::derive(&[1; 32]);
    let mut go = Command::new("go")
        .args(["run", "tests/interop.go"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = go.stdin.take().unwrap();
    input.write_all(&owner.target.to_bytes()).unwrap();
    input
        .write_all(&owner.target.seal(&CONTEXT, FRAME).unwrap())
        .unwrap();
    drop(input);
    let result = go.wait_with_output().unwrap();
    assert!(result.status.success());
    assert_eq!(owner.open(&CONTEXT, &result.stdout).unwrap(), FRAME);
}
