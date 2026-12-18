//go:build native && cgo

package main

/*
#cgo !local LDFLAGS: -L${SRCDIR}/../../target/ffi/workflow-bench -lworkflow_core_bridge
#cgo darwin,!local linux,!local LDFLAGS: -Wl,-rpath,${SRCDIR}/../../target/ffi/workflow-bench
#include "native.h"
*/
import "C"
import "unsafe"

type nativeSession struct{ handle *C.Session }

func init() {
	native = func() bridge { return &nativeSession{C.workflow_new()} }
	nativeHandles = func() bridge { return &typedSession{nativeSession: &nativeSession{C.workflow_new()}} }
	nativeOpaque = func() bridge { return &typedSession{nativeSession: &nativeSession{C.workflow_new()}, opaque: true} }
	nativePull = func() bridge { return &typedSession{nativeSession: &nativeSession{C.workflow_new()}, pull: true} }
	nativePullOpaque = func() bridge {
		return &typedSession{nativeSession: &nativeSession{C.workflow_new()}, pull: true, opaque: true}
	}
}

func (s *nativeSession) Advance(data []byte) ([]byte, error) {
	frame := C.workflow_advance(s.handle, (*C.uchar)(unsafe.Pointer(&data[0])), C.size_t(len(data)))
	return unsafe.Slice((*byte)(unsafe.Pointer(frame.data)), int(frame.len)), nil
}

func (s *nativeSession) Close() { C.workflow_free(s.handle) }
