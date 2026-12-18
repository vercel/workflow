use serde_json::json;
use workflow_sdk_payload::{
    Payload,
    devalue::{Shape, decode, decode_live, encode, encode_invocation, encode_live},
};

#[test]
fn live_invocations_require_the_marked_portable_envelope() {
    let input: Payload = serde_json::from_str(r#"[{"z":1,"a":1},true,null]"#).unwrap();
    let frame = encode_invocation(&input).unwrap();
    assert_eq!(
        frame,
        br#"devl[{"args":1,"closureVars":-1,"thisVal":-1,"stateRefs":3},[2,4,5],{"z":3,"a":3},1,true,null]"#
    );
    let decoded = decode_live(&frame, true).unwrap();
    assert_eq!(
        serde_json::to_string(&decoded).unwrap(),
        r#"[{"z":1,"a":1},true,null]"#
    );
    for unsupported in [
        r#"devl[{"args":1},[]]"#,
        r#"devl[{"args":1,"closureVars":3,"thisVal":-1,"stateRefs":2},[],1,[]]"#,
        r#"devl[{"args":1,"closureVars":2,"thisVal":-1,"stateRefs":3},[2],{},1]"#,
        r#"devl[{"args":1,"closureVars":-1,"thisVal":-1,"stateRefs":2},[],true]"#,
    ] {
        assert!(decode_live(unsupported.as_bytes(), true).is_err());
    }
}

#[test]
fn live_method_receivers_participate_in_replay_equality() {
    let method = |run_id| {
        format!(
            r#"devl[{{"args":1,"closureVars":-1,"thisVal":2,"stateRefs":7}},[],["Instance",3],{{"classId":4,"data":5}},"class//@workflow/core/runtime/run@5//Run",{{"runId":6}},"{run_id}",1]"#
        )
    };
    let first = method("wrun_owner");
    let input = decode_live(first.as_bytes(), true).unwrap();
    assert_eq!(encode_invocation(&input).unwrap(), first.as_bytes());
    assert_ne!(
        input,
        decode_live(method("wrun_other").as_bytes(), true).unwrap()
    );
    let unknown = first.replace("//Run", "//Unknown");
    let descriptor = decode_live(unknown.as_bytes(), true).unwrap();
    assert_eq!(encode_invocation(&descriptor).unwrap(), unknown.as_bytes());
    assert!(decode_live(first.replace("class//", "file:").as_bytes(), true).is_err());

    // The JS profile must not commandeer an application extension of the
    // same name in any other language's durable profile.
    let missing = decode_live(b"devl-1", false).unwrap();
    assert_eq!(encode_live(&missing).unwrap(), b"devl-1");
    let portable = encode(&missing, Shape::Value).unwrap();
    assert_eq!(decode(&portable, Shape::Value).unwrap(), missing);
    assert!(decode_live(&portable, false).is_err());
}

#[test]
fn live_state_preserves_source_paths_and_rejects_invalid_changes() {
    let descriptor = |name: &str, data| {
        json!({
            "$workflow": "extension", "type": format!("js.{name}"), "version": 1, "data": data
        })
    };
    let source = descriptor("StateSrcV1", json!(["hook:evnt_1", ["text", 0]]));
    let patch =
        |change| {
            Payload::new(descriptor("StateRefV1", json!({
        "kind": "patch", "logId": "chat", "version": "two", "base": "one", "ops": [change]
    }))).unwrap()
        };
    let valid = patch(json!({"op":"append","path":["items"],"items":[source]}));
    let bytes = encode_live(&valid).unwrap();
    assert_eq!(decode_live(&bytes, false).unwrap(), valid);
    assert!(decode(&bytes, Shape::Value).is_err());
    for invalid in [
        json!({"op":"set","path":[-1],"value":1}),
        json!({"op":"append","path":[],"items":false}),
        json!({"op":"order","path":[],"keys":[false]}),
        json!({"op":"del","path":[]}),
        json!({"op":"move","path":["items"]}),
    ] {
        assert!(encode_live(&patch(invalid)).is_err());
    }
    assert!(decode_live(br#"devl[["StateSrcV1",1],[2,3],"run",[4],-1]"#, false).is_err());
}

#[test]
fn stream_references_keep_foreign_owners_and_reject_ambiguous_framing() {
    let writable = br#"devl[["WritableStream",1],{"name":2,"runId":3,"deploymentId":4,"encryptionPublicKey":5},"strm_out","wrun_parent","dpl_parent","owner-key"]"#;
    let owner = decode_live(writable, false).unwrap();
    assert_eq!(encode_live(&owner).unwrap(), writable);
    let local = br#"devl[["WritableStream",1],{"name":2},"strm_out"]"#;
    assert_ne!(decode_live(local, false).unwrap(), owner);
    for invalid in [
        r#"devl[["ReadableStream",1],{"bodyInit":2,"name":3},"body","strm_in"]"#,
        r#"devl[["ReadableStream",1],{"name":2,"framing":3},"strm_in","framed-v1"]"#,
        r#"devl[["ReadableStream",1],{"name":2,"type":3,"framing":4},"strm_in","bytes","unknown"]"#,
        r#"devl[["WritableStream",1],{"name":2,"runId":3},"strm_out",false]"#,
        r#"devl[["Headers",1],[[2]],"missing-value"]"#,
    ] {
        assert!(decode_live(invalid.as_bytes(), false).is_err(), "{invalid}");
    }
}

#[test]
fn live_reads_do_not_turn_js_aliases_into_independent_objects() {
    let alias = br#"devl[[1,1],["Uint8Array",2],"."]"#;
    assert!(decode_live(alias, false).is_err());
    let expanded = decode(alias, Shape::Value).unwrap();
    assert_eq!(
        expanded.value().unwrap(),
        json!([
            {"$workflow":"bytes","value":""},
            {"$workflow":"bytes","value":""}
        ])
    );
    let distinct = br#"devl[[1,3],["Uint8Array",2],".",["Uint8Array",2]]"#;
    assert_eq!(decode_live(distinct, false).unwrap(), expanded);
    assert_eq!(encode(&expanded, Shape::Value).unwrap(), distinct);
}

#[test]
fn shared_references_and_sdk_step_metadata_decode_by_value() {
    // devalue reuses equal strings and can reference one object more than once.
    let input = br#"devl[{"args":1,"closureVars":-1,"stateRefs":5},[2],[3,3],{"name":4},"test",1]"#;
    let payload = decode(input, Shape::StepInput).unwrap();
    assert_eq!(
        &payload.value().unwrap(),
        &json!([{"name":"test"},{"name":"test"}])
    );
    for shape in [Shape::Value, Shape::WorkflowInput, Shape::StepInput] {
        assert_eq!(
            decode(&encode(&payload, shape).unwrap(), shape).unwrap(),
            payload
        );
    }
}

#[test]
fn binding_keeps_guest_order_while_durable_cbor_is_canonical() {
    let input = r#"{"status":"ok","reviewer":{"z":1,"a":2}}"#;
    let original: Payload = serde_json::from_str(input).unwrap();
    let bytes = cbor4ii::serde::to_vec(vec![], &original).unwrap();
    let received: Payload = cbor4ii::serde::from_slice(&bytes).unwrap();
    assert_eq!(serde_json::to_string(&received).unwrap(), input);
    let reordered: Payload =
        serde_json::from_str(r#"{"reviewer":{"a":2,"z":1},"status":"ok"}"#).unwrap();
    let canonical = |value| workflow_sdk_payload::cbor::encode(value, Shape::Value).unwrap();
    assert_eq!(canonical(&received), canonical(&reordered));
}

#[test]
fn logical_values_match_across_languages() {
    let a: Payload = serde_json::from_str(r#"{"n":1,"values":[null,true,0]}"#).unwrap();
    let b: Payload = serde_json::from_str(r#"{"values":[null,true,-0.0],"n":1.0}"#).unwrap();
    assert_eq!(a, b);
    let result = Some(Payload::default());
    let wire = serde_json::to_vec(&result).unwrap();
    assert_eq!(
        serde_json::from_slice::<Option<Payload>>(&wire).unwrap(),
        result
    );
    assert_ne!(wire, b"null");
    assert_eq!(
        encode(&Payload::default(), Shape::Value).unwrap(),
        b"devl[null]"
    );
}

#[test]
fn invalid_references_and_nonportable_values_are_rejected() {
    for frame in [
        "devl[]",
        "devl[[0]]",
        "devl[[3],true]",
        "devl[[-1]]",
        r#"devl[["Map",1],1]"#,
        r#"devl[["Uint8Array",1],"bad#"]"#,
        r#"devl[["Date",1],"invalid"]"#,
        r#"devl[["BigInt",1],"1e5"]"#,
        r#"devl[{"$workflow":1},"null"]"#,
        "devl[9007199254740992]",
        "other[1]",
    ] {
        assert!(decode(frame.as_bytes(), Shape::Value).is_err(), "{frame}");
    }
    // Repeated references must not expand without limit.
    let flat = json!([vec![1; 1024], "x".repeat(32768)]);
    assert!(decode(format!("devl{flat}").as_bytes(), Shape::Value).is_err());
}

#[cfg(feature = "storage")]
mod storage {
    use super::*;
    use workflow_sdk_payload::storage::{Codec, Compression};

    #[test]
    fn checkpoint_encryption_binds_the_run_metadata_and_purpose() {
        let reader = Codec::new(Compression::None, Some(&[1; 32]));
        let unkeyed = Codec::default();
        let wrong = Codec::new(Compression::None, Some(&[2; 32]));
        let raw = b"gzip-secret".repeat(4096);
        assert!(unkeyed.seal_checkpoint("run", b"meta", &raw).is_err());
        for mode in [Compression::None, Compression::Gzip, Compression::Zstd] {
            let codec = Codec::new(mode, Some(&[1; 32]));
            let mut frame = codec.seal_checkpoint("run", b"meta", &raw).unwrap();
            assert!(frame.starts_with(b"wpc1"));
            assert_eq!(frame.len() < raw.len(), !matches!(mode, Compression::None));
            assert_ne!(frame, codec.seal_checkpoint("run", b"meta", &raw).unwrap());
            assert_eq!(reader.open_checkpoint("run", b"meta", &frame).unwrap(), raw);
            assert!(reader.open_checkpoint("runm", b"eta", &frame).is_err());
            assert!(reader.open_checkpoint("run", b"other", &frame).is_err());
            assert!(reader.open_checkpoint("run", b"meta", &raw).is_err());
            assert!(wrong.open_checkpoint("run", b"meta", &frame).is_err());
            assert!(unkeyed.open_checkpoint("run", b"meta", &frame).is_err());
            assert!(
                reader
                    .open_checkpoint("run", b"meta", &frame[..25])
                    .is_err()
            );
            frame[22] ^= 1;
            assert!(reader.open_checkpoint("run", b"meta", &frame).is_err());
            frame[22] ^= 1;
            frame[..4].copy_from_slice(b"encr");
            assert!(
                reader
                    .decode(&frame, Shape::Value)
                    .unwrap_err()
                    .to_string()
                    .contains("authentication")
            );
        }
        let mut payload = reader.encode(&Payload::default(), Shape::Value).unwrap();
        payload[..4].copy_from_slice(b"wpc1");
        assert!(reader.open_checkpoint("run", b"meta", &payload).is_err());
    }

    #[test]
    fn opaque_formats_are_explicit_and_cannot_impersonate_wrappers() {
        for name in ["gzip", "zstd", "encr", "encp", "wph1", "", "extra"] {
            assert!(Codec::default().with_opaque(name).is_err());
        }
        let opaque = Codec::default().with_opaque("devl").unwrap();
        let class = Payload::frame(
            br#"devl[["Instance",1],{"classId":2,"data":3},"invoice",123]"#.to_vec(),
        )
        .unwrap();
        assert!(class.value().is_err());
        assert!(Codec::default().encode(&class, Shape::Value).is_err());
        let bytes = opaque.encode(&class, Shape::Value).unwrap();
        assert_eq!(opaque.decode(&bytes, Shape::Value).unwrap(), class);
        assert!(Codec::default().decode(&bytes, Shape::Value).is_err());
        assert!(opaque.decode(b"cbor\x01", Shape::Value).is_err());
        assert!(opaque.encode(&Payload::from(123), Shape::Value).is_err());
        let reason = Payload::new(json!("failed")).unwrap();
        let error = opaque.encode(&reason, Shape::Failure).unwrap();
        assert_eq!(opaque.decode(&error, Shape::Failure).unwrap(), reason);
    }

    #[test]
    fn short_frames_stay_plain_and_long_frames_use_the_selected_codec() {
        let tiny = Payload::from(-1);
        let large = Payload::new(json!({"body":"hello".repeat(4096)})).unwrap();
        for (mode, prefix) in [(Compression::Gzip, b"gzip"), (Compression::Zstd, b"zstd")] {
            let codec = Codec::new(mode, None);
            assert_eq!(codec.encode(&tiny, Shape::Value).unwrap(), b"devl[-1]");
            let frame = codec.encode(&large, Shape::WorkflowInput).unwrap();
            assert!(frame.starts_with(prefix));
            assert_eq!(
                Codec::default()
                    .decode(&frame, Shape::WorkflowInput)
                    .unwrap(),
                large
            );
            assert!(
                codec
                    .decode(&frame[..frame.len() / 2], Shape::WorkflowInput)
                    .is_err()
            );
        }
    }

    #[test]
    fn authentication_precedes_decompression_and_rejects_plaintext_downgrade() {
        let codec = Codec::new(Compression::Gzip, Some(&[1; 32]));
        let value = Payload::new(json!(["secret".repeat(1024), null])).unwrap();
        let mut frame = codec.encode(&value, Shape::StepInput).unwrap();
        assert!(frame.starts_with(b"encr"));
        assert_ne!(frame, codec.encode(&value, Shape::StepInput).unwrap());
        assert_eq!(codec.decode(&frame, Shape::StepInput).unwrap(), value);
        assert!(Codec::default().decode(&frame, Shape::StepInput).is_err());
        assert!(
            Codec::new(Compression::None, Some(&[2; 32]))
                .decode(&frame, Shape::StepInput)
                .is_err()
        );
        assert!(codec.decode(b"devl[1]", Shape::Value).is_err());
        assert!(codec.decode(&frame[..20], Shape::Value).is_err());
        *frame.last_mut().unwrap() ^= 1;
        assert!(
            codec
                .decode(&frame, Shape::StepInput)
                .unwrap_err()
                .to_string()
                .contains("authentication")
        );
    }
}
