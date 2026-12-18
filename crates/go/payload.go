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
	return value, nil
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
