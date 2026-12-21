package main

import (
	"bytes"
	"fmt"
	"reflect"

	"github.com/fxamacker/cbor/v2"
)

// CBOR is only the binding transport; all durable encoding is in Rust.
var controlDecoder = must(cbor.DecOptions{
	DefaultMapType:  reflect.TypeFor[object](),
	IntDec:          cbor.IntDecConvertSignedOrFail,
	MaxNestedLevels: 128,
}.DecMode())

// UnknownExtension owns a decoded portable extension. The Go guest can
// route or forward it without knowing how to interpret its contents.
type UnknownExtension struct{ descriptor object }

func (u *UnknownExtension) Type() string    { return u.descriptor["type"].(string) }
func (u *UnknownExtension) Version() uint32 { return uint32(u.descriptor["version"].(int64)) }
func (u *UnknownExtension) String() string {
	return fmt.Sprintf("UnknownExtension(%q, %d)", u.Type(), u.Version())
}
func (u *UnknownExtension) GoString() string { return u.String() }
func (u *UnknownExtension) MarshalCBOR() ([]byte, error) {
	return cbor.Marshal(u.descriptor)
}

// Only call on private, freshly decoded trees. Stop at an unknown
// extension: its entire subtree belongs to the originating binding.
func reviveExtensions(value any) any {
	switch v := value.(type) {
	case object:
		if v["$workflow"] == "extension" {
			return &UnknownExtension{v}
		}
		for key, child := range v {
			v[key] = reviveExtensions(child)
		}
	case []any:
		for i, child := range v {
			v[i] = reviveExtensions(child)
		}
	}
	return value
}

// Only the Rust codec reads or writes durable frames. A bridge response may
// alias WASM or C memory until the next call, so return an owned copy.
type PayloadCodec struct{ core bridge }

func (c PayloadCodec) call(op byte, data []byte) ([]byte, error) {
	response, err := c.core.Advance(append([]byte{'P', op}, data...))
	if err != nil {
		return nil, err
	}
	if len(response) == 0 || response[0] != 'V' {
		return nil, fmt.Errorf("payload codec: %s", response)
	}
	return bytes.Clone(response[1:]), nil
}

func (c PayloadCodec) Encode(value any) ([]byte, error) {
	data, err := cbor.Marshal(value)
	if err != nil {
		return nil, err
	}
	return c.call('c', data)
}

func (c PayloadCodec) Decode(frame []byte) (any, error) {
	data, err := c.call('d', frame)
	if err != nil {
		return nil, err
	}
	var value any
	if err := controlDecoder.Unmarshal(data, &value); err != nil {
		return nil, err
	}
	if tag, ok := value.(object); ok && tag["$workflow"] == "null" {
		return nil, nil
	}
	return reviveExtensions(value), nil
}

func (c PayloadCodec) EncodeBytes(data []byte) ([]byte, error)  { return c.call('B', data) }
func (c PayloadCodec) DecodeBytes(frame []byte) ([]byte, error) { return c.call('Y', frame) }

// No application type is registered. Pass the unknown value through an
// actual hook -> step activation without reconstructing a class.
func forward(create factory, frame []byte) []byte {
	session := newSession(create, store)
	defer session.Close()
	codec := PayloadCodec{session.core}
	value := must(codec.Decode(frame))
	must(session.Deliver(nil, object{"now_ms": 0, "jobs": []object{}}))
	result := must(session.Deliver(nil, object{"now_ms": 1, "jobs": []object{{"Hook": object{"id": 0, "value": value}}}}))
	return must(codec.Encode(result.Effects[0]["Step"].(object)["input"]))
}
