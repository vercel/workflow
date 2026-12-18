//go:build native && cgo

package main

import (
	"bytes"
	"strings"
	"testing"
)

func startDocument(t *testing.T, create factory, program program, value any) *Session {
	t.Helper()
	s := newSession(create, program)
	t.Cleanup(s.Close)
	if _, err := s.Deliver(nil, object{"now_ms": 0, "jobs": []object{}}); err != nil {
		t.Fatal(err)
	}
	second, err := s.Deliver(nil, object{"now_ms": 1, "jobs": []object{{"Hook": object{"id": 0, "value": value}}}})
	if err != nil {
		t.Fatal(err)
	}
	checkEqual(second.Effects, []object{{"Step": object{"id": 1, "name": "store", "input": value}}})
	return s
}

func TestOpaqueLifetime(t *testing.T) {
	for name, create := range map[string]factory{"pull": nativePullOpaque, "callback": nativeOpaque} {
		t.Run(name, func(t *testing.T) {
			// This is not a portable tree: neither adapter can project it.
			frame := object{"$workflow": "frame", "value": []byte("priv\x00foreign")}
			value := object{"$workflow": "frame", "value": []byte("priv\x00second")}
			last := object{"now_ms": 2, "jobs": []object{{"Step": object{"id": 1, "value": value}}}}
			valid := startDocument(t, create, store, frame)
			done, err := valid.Deliver(nil, last)
			if err != nil {
				t.Fatal(err)
			}
			checkEqual(done.Result, value)

			stale := startDocument(t, create, func(w *Workflow) any {
				first := w.Hook("document").Await()
				w.Step("store", first).Await()
				return first
			}, frame)
			if _, err := stale.Deliver(nil, last); err == nil || !strings.Contains(err.Error(), "expired payload handle") {
				t.Fatalf("stale root was not rejected: %v", err)
			}
		})
	}
}

func TestTypedGuestOwnership(t *testing.T) {
	for name, create := range map[string]factory{"pull": nativePull, "callback": nativeHandles} {
		t.Run(name, func(t *testing.T) {
			doc := object{"bytes": bytes.Repeat([]byte{42}, 65536), "other": []any{false, nil, 2.75, "東京"}}
			s := startDocument(t, create, func(w *Workflow) any {
				first := w.Hook("document").Await().(object)
				w.Step("store", first).Await()
				// The next activation invalidated every native view from the
				// previous one. The guest's own byte copy remains writable.
				first["bytes"].([]byte)[0] = 7
				return first
			}, doc)
			done, err := s.Deliver(nil, object{"now_ms": 2, "jobs": []object{{"Step": object{"id": 1, "value": 1}}}})
			if err != nil {
				t.Fatal(err)
			}
			if doc["bytes"].([]byte)[0] != 42 || done.Result.(object)["bytes"].([]byte)[0] != 7 {
				t.Fatal("guest data aliases borrowed storage")
			}
		})
	}
}

func TestTypedPanicIsReturned(t *testing.T) {
	for name, create := range map[string]factory{"pull": nativePull, "callback": nativeHandles} {
		t.Run(name, func(t *testing.T) {
			s := newSession(create, func(*Workflow) any { panic("guest failure") })
			defer s.Close()
			if _, err := s.Deliver(nil, object{"now_ms": 0, "jobs": []object{}}); err == nil || !strings.Contains(err.Error(), "guest failure") {
				t.Fatalf("expected guest error, got %v", err)
			}
		})
	}
}
