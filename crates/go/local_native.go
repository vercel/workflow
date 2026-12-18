//go:build local && cgo

package main

/*
#cgo LDFLAGS: -L${SRCDIR}/../../target/local-go/workflow-bench -lworkflow_core_bridge
#cgo darwin linux LDFLAGS: -Wl,-rpath,${SRCDIR}/../../target/local-go/workflow-bench
#include "local.h"
*/
import "C"
import (
	"errors"
	"sync"
	"unsafe"
)

type sqliteWorld struct {
	mu     sync.Mutex
	handle *C.World
}

func init() {
	openLocal = func(directory string) (localWorld, error) {
		if directory == "" {
			return nil, errors.New("missing Local World directory")
		}
		w := &sqliteWorld{handle: C.workflow_local_new()}
		path := []byte(directory)
		response := C.workflow_local_open(w.handle, (*C.uchar)(&path[0]), C.size_t(len(path)))
		if response.failed {
			err := errors.New(string(unsafe.Slice((*byte)(unsafe.Pointer(response.data)), int(response.len))))
			w.Close()
			return nil, err
		}
		return w, nil
	}
}

func (w *sqliteWorld) Request(data []byte) ([]byte, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.handle == nil {
		return nil, errors.New("local world closed")
	}
	if len(data) == 0 {
		return nil, errors.New("empty local world request")
	}
	frame := C.workflow_local_request(w.handle, (*C.uchar)(&data[0]), C.size_t(len(data)))
	// The Rust handle reuses its output on the next call.
	output := unsafe.Slice((*byte)(unsafe.Pointer(frame.data)), int(frame.len))
	if frame.failed {
		return nil, errors.New(string(output))
	}
	return append([]byte(nil), output...), nil
}

func (w *sqliteWorld) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.handle != nil {
		C.workflow_local_free(w.handle)
		w.handle = nil
	}
}
