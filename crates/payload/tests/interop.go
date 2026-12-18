// Independent Go 1.26 peer for the Rust hybrid envelope test.
package main

import (
	"bytes"
	"crypto/hkdf"
	"crypto/hpke"
	"crypto/sha256"
	"encoding/binary"
	"io"
	"os"
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func main() {
	kem, kdf, aead := hpke.MLKEM768X25519(), hpke.HKDFSHA256(), hpke.AES256GCM()
	seed := must(hkdf.Key(sha256.New, bytes.Repeat([]byte{1}, 32), nil, "workflow/wph1/recipient", 32))
	key := must(kem.DeriveKeyPair(seed))
	info := []byte("workflow/wph1/hpke-base")
	aad := []byte("wph1")
	for _, s := range []string{"orders", "run-1", "hook/review"} {
		aad = binary.BigEndian.AppendUint32(aad, uint32(len(s)))
		aad = append(aad, s...)
	}
	data := must(io.ReadAll(os.Stdin))
	header := append([]byte("wpk1"), key.PublicKey().Bytes()...)
	header = append(header, "wph1"...)
	body, ok := bytes.CutPrefix(data, header)
	if !ok || len(body) < 1120+16 {
		panic("recipient derivation or suite mismatch")
	}
	reader := must(hpke.NewRecipient(body[:1120], key, kdf, aead, info))
	frame := must(reader.Open(aad, body[1120:]))
	if !bytes.Equal(frame, []byte("cbor\x43\x00\xff\x07")) {
		panic("different payload")
	}
	enc, writer, err := hpke.NewSender(key.PublicKey(), kdf, aead, info)
	if err != nil {
		panic(err)
	}
	out := append([]byte("wph1"), enc...)
	must(os.Stdout.Write(append(out, must(writer.Seal(aad, frame))...)))
}
