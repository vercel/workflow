//go:build native && cgo

package main

/*
#include "native.h"

extern int workflowGoActivate(uintptr_t, uint32_t, double, Resolution *, size_t,
                              ReplySink *, PayloadScope *);

static int activate(void *ctx, uint32_t first, double now, const Resolution *jobs,
                    size_t count, ReplySink *sink, PayloadScope *scope) {
    return workflowGoActivate(*(uintptr_t *)ctx, first, now, (Resolution *)jobs,
                              count, sink, scope);
}

static Frame drive(Session *s, uint8_t *data, size_t len, uintptr_t token) {
    return workflow_drive(s, data, len, &token, activate);
}

// Construct the pointer-bearing descriptor on the C stack. The Rust builder
// copies text/bytes synchronously; no Go address survives this call.
static int push(PayloadScope *scope, uint32_t kind, double number,
                const uint8_t *data, size_t len) {
    ValueView node = {.kind = kind, .number = number, .data = data, .len = len};
    return workflow_push(scope, &node);
}

// Group small reply fields to amortize cgo crossings. The arrays are
// pointer-free; only this C stack frame constructs borrowed ValueViews.
typedef struct { uint32_t kind, len; double number; } Field;
static int flush_fields(PayloadScope *scope, const Field *fields, size_t n,
                        const uint8_t *bytes, size_t size) {
    size_t offset = 0;
    for (size_t i = 0; i < n; ++i) {
        Field field = fields[i];
        const uint8_t *span = NULL;
        if (field.kind == V_TEXT || field.kind == V_BYTES) {
            if (field.len > size - offset) return -1;
            span = bytes + offset;
            offset += field.len;
        }
        if (push(scope, field.kind, field.number, span, field.len)) return -1;
    }
    return offset == size ? 0 : -1;
}
*/
import "C"

import (
	"fmt"
	"math"
	"runtime/cgo"
	"unsafe"
)

type typedSession struct {
	*nativeSession
	opaque bool
	pull   bool
}

func (s *typedSession) RequiresWorker() bool { return !s.pull }

type delivery struct {
	activate func(activation) reply
	opaque   bool
	err      error
}

func (s *typedSession) Drive(data []byte, activate func(activation) reply) ([]byte, error) {
	state := &delivery{activate: activate, opaque: s.opaque}
	if s.pull {
		return state.drivePull(func(batch *C.Batch) C.Frame {
			frame := C.workflow_pull(s.handle, (*C.uint8_t)(unsafe.Pointer(unsafe.SliceData(data))), C.size_t(len(data)), C.bool(s.opaque), batch)
			data = nil
			return frame
		})
	}
	token := cgo.NewHandle(state)
	defer token.Delete()
	frame := C.drive(s.handle, (*C.uint8_t)(unsafe.Pointer(unsafe.SliceData(data))), C.size_t(len(data)), C.uintptr_t(token))
	if state.err != nil {
		return nil, state.err
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(frame.data)), int(frame.len)), nil
}

// No C-to-Go reentry. Consume the entire borrowed batch, including all
// reply writes, before advancing Rust and invalidating its views.
func (d *delivery) drivePull(pull func(*C.Batch) C.Frame) (out []byte, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("guest activation: %v", p)
		}
	}()
	var batch C.Batch
	for {
		frame := pull(&batch)
		if frame.len != 0 {
			return unsafe.Slice((*byte)(unsafe.Pointer(frame.data)), int(frame.len)), nil
		}
		values := scope{values: batch.builder, sink: batch.sink, views: unsafe.Slice(batch.views, int(batch.view_count))}
		d.run(values, uint32(batch.first), uint64(batch.now), unsafe.Slice(batch.jobs, int(batch.count)))
	}
}

// A token can be forwarded only as a root in the current callback. It never
// contains a foreign pointer and does not keep any borrowed storage alive.
type opaqueToken struct {
	owner *byte
	id    C.int32_t
}

type scope struct {
	values *C.PayloadScope
	sink   *C.ReplySink
	owner  *byte
	views  []C.ValueView
	writer *fieldBatch
}

type fieldBatch struct {
	items       [64]C.Field
	data        [2048]byte
	count, used int
}

func (b *fieldBatch) flush(scope *C.PayloadScope) {
	if b.count == 0 {
		return
	}
	if C.flush_fields(scope, &b.items[0], C.size_t(b.count), (*C.uint8_t)(unsafe.Pointer(&b.data[0])), C.size_t(b.used)) != 0 {
		panic("invalid payload fields")
	}
	b.count, b.used = 0, 0
}

//export workflowGoActivate
func workflowGoActivate(token C.uintptr_t, first C.uint32_t, now C.double, jobs *C.Resolution, count C.size_t, sink *C.ReplySink, values *C.PayloadScope) (status C.int) {
	d := cgo.Handle(token).Value().(*delivery)
	// Never unwind a Go panic through a Rust frame.
	defer func() {
		if p := recover(); p != nil {
			d.err = fmt.Errorf("guest activation: %v", p)
			status = -1
		}
	}()
	d.run(scope{values: values, sink: sink}, uint32(first), uint64(now), unsafe.Slice(jobs, int(count)))
	return 0
}

func (d *delivery) run(s scope, first uint32, now uint64, jobs []C.Resolution) {
	if d.opaque {
		s.owner = new(byte)
	}
	a := activation{FirstID: first}
	a.Turn.Now = now
	a.Turn.Jobs = make([]resolution, len(jobs))
	for i, job := range jobs {
		r := &a.Turn.Jobs[i]
		r.ID = uint32(job.id)
		if job.present == 0 {
			continue
		}
		if d.opaque {
			r.Value = opaqueToken{s.owner, job.value}
		} else {
			r.Value = s.read(job.value)
		}
	}
	response := d.activate(a)
	for _, call := range response.Calls {
		s.command(call)
	}
	if response.Result != nil {
		s.send(0, "", s.payload(response.Result), 0, 0)
	}
}

func (s scope) read(id C.int32_t) any {
	var v C.ValueView
	if s.views != nil {
		v = s.views[int(id)-1]
	} else if C.workflow_inspect(s.values, id, &v) != 0 {
		panic("cannot project payload; opaque frame requires its owning codec")
	}
	switch v.kind {
	case C.V_NULL:
		return nil
	case C.V_BOOL:
		return v.number != 0
	case C.V_NUMBER:
		n := float64(v.number)
		if math.Trunc(n) == n {
			return int64(n)
		}
		return n
	case C.V_TEXT:
		return C.GoStringN((*C.char)(unsafe.Pointer(v.data)), C.int(v.len))
	case C.V_BYTES:
		return C.GoBytes(unsafe.Pointer(v.data), C.int(v.len))
	case C.V_ARRAY:
		out := make([]any, int(v.len))
		for i := range out {
			out[i] = s.read(v.first + C.int32_t(i))
		}
		return out
	case C.V_OBJECT:
		out := make(object, int(v.len))
		for i := 0; i < int(v.len); i++ {
			key := v.first + C.int32_t(2*i)
			out[s.read(key).(string)] = s.read(key + 1)
		}
		return out
	default:
		panic("unknown payload kind")
	}
}

func (s *scope) push(v any, depth int) {
	if depth > 129 {
		panic("payload nested too deeply")
	}
	var kind C.uint32_t
	var number float64
	var data *byte
	var size int
	switch value := v.(type) {
	case *UnknownExtension:
		s.push(value.descriptor, depth)
		return
	case nil:
		kind = C.V_NULL
	case bool:
		kind = C.V_BOOL
		if value {
			number = 1
		}
	case int:
		kind, number = C.V_NUMBER, float64(value)
	case int32:
		kind, number = C.V_NUMBER, float64(value)
	case int64:
		kind, number = C.V_NUMBER, float64(value)
	case uint32:
		kind, number = C.V_NUMBER, float64(value)
	case uint64:
		kind, number = C.V_NUMBER, float64(value)
	case float64:
		kind, number = C.V_NUMBER, value
	case string:
		kind, data, size = C.V_TEXT, unsafe.StringData(value), len(value)
	case []byte:
		kind, data, size = C.V_BYTES, unsafe.SliceData(value), len(value)
	case []any:
		kind, size = C.V_ARRAY, len(value)
		for _, item := range value {
			s.push(item, depth+1)
		}
	case object:
		kind, size = C.V_OBJECT, len(value)
		for key, item := range value {
			s.push(key, depth+1)
			s.push(item, depth+1)
		}
	default:
		panic(fmt.Sprintf("unsupported portable type %T", v))
	}
	if b := s.writer; b != nil {
		span := 0
		if kind == C.V_TEXT || kind == C.V_BYTES {
			span = size
		}
		if b.count == len(b.items) || b.used+span > len(b.data) {
			b.flush(s.values)
		}
		// Large byte strings go straight to the Rust builder in one call.
		if span <= len(b.data) {
			b.items[b.count] = C.Field{kind: kind, len: C.uint32_t(size), number: C.double(number)}
			b.count++
			if span > 0 {
				b.used += copy(b.data[b.used:], unsafe.Slice(data, span))
			}
			return
		}
	}
	if C.push(s.values, kind, C.double(number), (*C.uint8_t)(unsafe.Pointer(data)), C.size_t(size)) != 0 {
		panic("invalid payload node")
	}
}

func (s scope) payload(v any) C.int32_t {
	if token, ok := v.(opaqueToken); ok {
		if s.owner == nil || token.owner != s.owner {
			panic("expired payload handle")
		}
		return token.id
	}
	if tag, ok := v.(object); ok && len(tag) == 1 && tag["$workflow"] == "null" {
		v = nil
	}
	switch v.(type) {
	case []any, object, *UnknownExtension:
		s.writer = &fieldBatch{}
	}
	s.push(v, 0)
	if s.writer != nil {
		s.writer.flush(s.values)
	}
	id := C.workflow_seal(s.values)
	if id == 0 {
		panic("invalid payload")
	}
	return id
}

func (s scope) send(kind C.uint32_t, name string, id C.int32_t, retries uint32, delay uint64) {
	if C.workflow_emit(s.sink, kind, (*C.char)(unsafe.Pointer(unsafe.StringData(name))), C.size_t(len(name)), id, C.uint32_t(retries), C.double(delay)) != 0 {
		panic("invalid workflow call")
	}
}

func (s scope) command(call object) {
	switch {
	case call["Step"] != nil:
		step := call["Step"].(object)
		s.send(1, step["name"].(string), s.payload(step["input"]), 0, 0)
	case call["Sleep"] != nil:
		s.send(2, "", 0, 0, call["Sleep"].(object)["delay_ms"].(uint64))
	case call["Hook"] != nil:
		s.send(3, call["Hook"].(object)["token"].(string), 0, 0, 0)
	case call["RetryingStep"] != nil:
		step := call["RetryingStep"].(object)
		s.send(4, step["name"].(string), s.payload(step["input"]), step["max_retries"].(uint32), step["delay_ms"].(uint64))
	default:
		panic("unknown workflow call")
	}
}
