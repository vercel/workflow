//go:build native && local && cgo

package main

/*
#include "local.h"
#include "native.h"
typedef struct Delivery Delivery;
Response workflow_local_prepare(World *, const uint8_t *, size_t, bool, Delivery **);
Frame workflow_local_continue(Delivery *, const uint8_t *, size_t);
Frame workflow_local_pull(Delivery *, Batch *);
void workflow_local_park(Delivery *);
void workflow_local_delivery_free(Delivery *);
*/
import "C"
import (
	"errors"
	"sync"
	"unsafe"

	"github.com/fxamacker/cbor/v2"
)

type Delivery struct {
	RunID        string   `json:"run_id"`
	WorkflowName string   `json:"workflow_name"`
	ExpectedSeq  *uint64  `json:"expected_seq,omitempty"`
	Jobs         []object `json:"jobs,omitempty"`
}

type Cursor struct {
	Seq    uint64 `json:"seq"`
	InBand uint64 `json:"seq_in_band"`
}

type Committed struct {
	Cursor   Cursor   `json:"cursor"`
	Effects  []object `json:"effects"`
	Result   any      `json:"result"`
	Terminal any      `json:"terminal,omitempty"`
}

// Only preparation borrows the World handle. Do not hold the Go lock
// across a guest yield; the Rust continuation owns its connection reference.
func (w *sqliteWorld) prepare(data []byte, opaque bool) (*C.Delivery, any, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.handle == nil {
		return nil, nil, errors.New("local world closed")
	}
	var handle *C.Delivery
	frame := C.workflow_local_prepare(w.handle, (*C.uint8_t)(unsafe.Pointer(&data[0])), C.size_t(len(data)), C.bool(opaque), &handle)
	raw := unsafe.Slice((*byte)(unsafe.Pointer(frame.data)), int(frame.len))
	if frame.failed {
		return nil, nil, errors.New(string(raw))
	}
	var argument any
	if err := controlDecoder.Unmarshal(raw, &argument); err != nil {
		C.workflow_local_delivery_free(handle)
		return nil, nil, err
	}
	if tag, ok := argument.(object); ok && tag["$workflow"] == "null" {
		argument = nil
	}
	return handle, reviveExtensions(argument), nil
}

// Deliver drives one cold replay. A receipt reference is {"receipt":id}.
// Only a successful, fenced commit returns dispatchable effects.
func (w *sqliteWorld) Deliver(request Delivery, fn func(*Workflow, any) any, opaque bool) (Committed, error) {
	session := w.Session(fn, opaque)
	defer session.Close()
	return session.Deliver(request)
}

// LocalSession owns one coroutine and engine. Its first delivery binds the
// run; all subsequent requests must address the same run and workflow.
type LocalSession struct {
	mu     sync.Mutex
	world  *sqliteWorld
	fn     func(*Workflow, any) any
	opaque bool
	handle *C.Delivery
	guest  *Session
}

func (w *sqliteWorld) Session(fn func(*Workflow, any) any, opaque bool) *LocalSession {
	return &LocalSession{world: w, fn: fn, opaque: opaque}
}

func (s *LocalSession) close() {
	s.world, s.fn = nil, nil
	if s.handle != nil {
		C.workflow_local_delivery_free(s.handle)
		s.handle = nil
	}
	if s.guest != nil {
		guest := s.guest
		s.guest = nil
		guest.stop()
	}
}

func (s *LocalSession) Close() error {
	if !s.mu.TryLock() {
		return errors.New("local session busy")
	}
	defer s.mu.Unlock()
	s.close()
	return nil
}

func (s *LocalSession) Deliver(request Delivery) (Committed, error) {
	if !s.mu.TryLock() {
		return Committed{}, errors.New("local session busy")
	}
	defer s.mu.Unlock()
	if s.world == nil {
		return Committed{}, errors.New("local session closed")
	}
	keep := false
	defer func() {
		if !keep {
			s.close()
		}
	}()
	data, err := cbor.Marshal(request)
	if err != nil {
		return Committed{}, err
	}
	if s.handle == nil {
		handle, argument, err := s.world.prepare(data, s.opaque)
		if err != nil {
			return Committed{}, err
		}
		s.handle = handle
		fn := s.fn
		s.guest = newGuest(func(cx *Workflow) any { return fn(cx, argument) }, false)
	} else {
		status := C.workflow_local_continue(s.handle, (*C.uint8_t)(unsafe.Pointer(&data[0])), C.size_t(len(data)))
		if status.len != 0 {
			raw := unsafe.Slice((*byte)(unsafe.Pointer(status.data)), int(status.len))
			return Committed{}, errors.New(string(raw[1:]))
		}
	}
	driver := delivery{activate: s.guest.activate, opaque: s.opaque}
	frame, err := driver.drivePull(func(batch *C.Batch) C.Frame { return C.workflow_local_pull(s.handle, batch) })
	if err != nil {
		return Committed{}, err
	}
	if frame[0] != 'H' {
		return Committed{}, errors.New(string(frame[1:]))
	}
	var result Committed
	if err := controlDecoder.Unmarshal(frame[1:], &result); err != nil {
		return Committed{}, err
	}
	keep = result.Result == nil && result.Terminal == nil
	if keep {
		C.workflow_local_park(s.handle)
	}
	return result, nil
}
