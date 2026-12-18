use anyhow::Result;
use serde_json::{Value, json};
use workflow_sdk_payload::{Format, Payload, Shape, arena::Arena, cbor, extension::Extension};

#[derive(Debug, PartialEq)]
struct Invoice(u32);

impl Extension for Invoice {
    const TYPE: &'static str = "com.example.Invoice";
    const VERSION: u32 = 1;
    fn reduce(&self) -> Result<Value> {
        Ok(json!({"cents":self.0}))
    }
    fn revive(data: &Value) -> Result<Self> {
        Ok(Self(serde_json::from_value(data["cents"].clone())?))
    }
}

#[test]
fn extensions_are_versioned_values_even_without_a_reviver() -> Result<()> {
    let invoice = Invoice(1225);
    let value = invoice.to_payload()?;
    for format in [Format::Cbor, Format::Devl] {
        for shape in [Shape::WorkflowInput, Shape::StepInput, Shape::Value] {
            let bytes = format.encode(&value, shape)?;
            let decoded = format.decode(&bytes, shape)?;
            assert_eq!(Invoice::from_payload(&decoded)?, invoice);
            assert_eq!(format.encode(&decoded, shape)?, bytes);
        }
    }
    let unknown = Payload::new(
        json!({"$workflow":"extension","type":"com.example.Invoice","version":2,"data":[value,null]}),
    )?;
    let encoded = cbor::encode(&unknown, Shape::Value)?;
    assert_eq!(&encoded[..10], b"cbor\x83\x01\x00\xd9\xea\x60");
    let forwarded = cbor::decode(&encoded, Shape::Value)?;
    assert_eq!(forwarded, unknown);
    assert!(Invoice::from_payload(&forwarded).is_err());
    Ok(())
}

#[test]
fn binary_and_typed_scalars_have_stable_wire_encodings() -> Result<()> {
    let raw = [0, 255, 7];
    let frame = cbor::encode_bytes(&raw, Shape::Value)?;
    assert_eq!(frame, b"cbor\x83\x01\x00\x43\x00\xff\x07");
    assert_eq!(cbor::decode_bytes(&frame, Shape::Value)?, raw);
    let binary = Payload::new(json!({"$workflow":"bytes","value":"AP8H"}))?;
    assert_eq!(cbor::encode(&binary, Shape::Value)?, frame);
    let typed = Payload::new(json!([
        {"$workflow":"date","value":"2026-12-17T01:02:03.456Z"},
        {"$workflow":"bigint","value":"0"},
        {"$workflow":"bigint","value":"-1"},
        {"$workflow":"bigint","value":"-18446744073709551617"},
        {"$workflow":"bigint","value":"9007199254740993"},
        binary, null, false, 1.25, "東京"
    ]))?;
    let encoded = cbor::encode(&typed, Shape::WorkflowInput)?;
    assert_eq!(cbor::decode(&encoded, Shape::WorkflowInput)?, typed);
    assert!(cbor::decode(&encoded, Shape::StepInput).is_err());
    let ordered = Payload::new(json!({"aa":1,"z":2}))?;
    assert_eq!(
        cbor::encode(&ordered, Shape::Value)?,
        b"cbor\x83\x01\x00\xa2\x61z\x02\x62aa\x01"
    );
    Ok(())
}

#[test]
fn invalid_profiles_and_ambiguous_tags_fail_closed() {
    let mut output = vec![b'V'];
    for invalid in [
        &b"cbor\x83\x02\x00\x01"[..],              // unknown profile
        b"cbor\x83\x01\x00\x01\x02",               // trailing data
        b"cbor\x83\x01\x00\xa2\x61a\x01\x61a\x02", // duplicate keys
        b"cbor\x83\x01\x00\xa1\x69$workflow\x01",
        b"cbor\x83\x01\x00\x9f\xff",
        b"cbor\x83\x01\x00\xfb\x7f\xf0\x00\x00\x00\x00\x00\x00",
        b"cbor\x83\x01\x00\xd9\xea\x61\x80",
        b"cbor\x83\x01\x00\xd9\xea\x60\x83\x61X\x00\xf6",
        b"cbor\x83\x01\x00\xd9\xea\x60\x82\x61X\x01",
        b"cbor\x83\x01\x00\x5a\xff\xff\xff\xff",
    ] {
        assert!(cbor::decode(invalid, Shape::Value).is_err(), "{invalid:?}");
        assert!(cbor::decode_into(invalid, &mut output).is_err());
        assert_eq!(output, b"V");
    }
    let mut deep = b"cbor\x83\x01\x00".to_vec();
    deep.extend([0x81; 65]);
    deep.push(1);
    assert!(cbor::decode(&deep, Shape::Value).is_err());
    for name in ["", "has:separator", "a/b", &"x".repeat(256)] {
        assert!(
            Payload::new(json!({"$workflow":"extension","type":name,"version":1,"data":null}))
                .is_err()
        );
    }
}

#[test]
fn transfer_and_tree_decoding_agree_on_nested_binary_and_tags() -> Result<()> {
    let value = Payload::new(json!({
        "items": [
            null, [], false, 3.25, -123, "東京", {"$workflow":"date","value":"2026-12-17T01:02:03.456Z"},
            {"$workflow":"bigint","value":"-18446744073709551617"},
            {"$workflow":"extension","type":"test.Packet","version":1,
             "data":{"body":{"$workflow":"bytes","value":"AP8H"}}}
        ]
    }))?;
    let frame = cbor::encode(&value, Shape::Value)?;
    let mut output = vec![b'V'];
    cbor::decode_into(&frame, &mut output)?;
    assert!(output.windows(4).any(|s| s == b"\x43\x00\xff\x07"));
    assert!(!output.windows(4).any(|s| s == b"AP8H"));
    let via_transfer: Payload = cbor4ii::serde::from_slice(&output[1..])?;
    assert_eq!(via_transfer, value);
    assert_eq!(cbor::decode(&frame, Shape::Value)?, via_transfer);
    Ok(())
}

#[test]
fn arena_releases_unpinned_inputs_without_recycling_old_ids() -> Result<()> {
    let mut arena = Arena::default();
    let a = arena.insert(b"testA")?;
    let b = arena.insert(b"testB")?;
    assert_eq!(arena.insert(b"testA")?, a);
    arena.retain([b].iter());
    assert!(arena.get(a).is_err());
    assert_eq!(arena.get(b)?, b"testB");
    assert_ne!(arena.insert(b"testA")?, a);
    Ok(())
}

#[cfg(feature = "storage")]
#[test]
fn cbor_and_devalue_share_compression_and_authentication() -> Result<()> {
    use workflow_sdk_payload::storage::{Codec, Compression};
    let value =
        Payload::new(json!({"note":"invoice ".repeat(1024),"invoice":Invoice(99).to_payload()?}))?;
    for format in [Format::Devl, Format::Cbor] {
        for (compression, marker) in [(Compression::Gzip, b"gzip"), (Compression::Zstd, b"zstd")] {
            let codec = Codec::new(compression, None).with_format(format);
            assert!(codec.encode(&value, Shape::StepInput)?.starts_with(marker));
            let protected = Codec::new(compression, Some(&[1; 32])).with_format(format);
            let mut frame = protected.encode(&value, Shape::StepInput)?;
            assert!(frame.starts_with(b"encr"));
            assert_eq!(protected.decode(&frame, Shape::StepInput)?, value);
            *frame.last_mut().unwrap() ^= 1;
            assert!(protected.decode(&frame, Shape::StepInput).is_err());
        }
    }
    Ok(())
}
