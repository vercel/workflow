// The Go guest runs as a single cooperative coroutine. iter.Pull lets Await
// yield to the core without a background worker or a goroutine scheduling race.
package main

import (
	"fmt"
	"iter"

	"github.com/fxamacker/cbor/v2"
)

type object = map[string]any

type Record struct {
	Turn     object   `json:"turn"`
	Effects  []object `json:"effects"`
	Result   any      `json:"result"`
	Terminal any      `json:"terminal,omitempty"`
}

type activation struct {
	FirstID uint32 `json:"first_id"`
	Turn    struct {
		Now  uint64       `json:"now_ms"`
		Jobs []resolution `json:"jobs"`
	} `json:"turn"`
}

type resolution struct {
	ID    uint32 `json:"id"`
	Value any    `json:"value"`
}

type reply struct {
	Calls  []object `json:"calls"`
	Result any      `json:"result"`
}

type Workflow struct {
	NowMS   uint64
	firstID uint32
	calls   []object
	waiting map[uint32]*Future
	yield   func(any) bool
}

type Future struct {
	workflow *Workflow
	ready    bool
	value    any
}

// Unwind an abandoned suspended workflow when its host closes the iterator.
type discarded struct{}

func (f *Future) Await() any {
	for !f.ready {
		if !f.workflow.yield(nil) {
			panic(discarded{})
		}
	}
	return f.value
}

func (f *Future) Integer() int32 {
	value := f.Await().(int64)
	if value != int64(int32(value)) {
		panic("expected a signed 32-bit integer")
	}
	return int32(value)
}

func (w *Workflow) request(call object) *Future {
	f := &Future{workflow: w}
	w.waiting[w.firstID+uint32(len(w.calls))] = f
	w.calls = append(w.calls, call)
	return f
}

func (w *Workflow) Step(name string, input any) *Future {
	return w.request(object{"Step": object{"name": name, "input": input}})
}

func (w *Workflow) Sleep(ms uint64) {
	w.request(object{"Sleep": object{"delay_ms": ms}}).Await()
}

func (w *Workflow) Hook(token string) *Future {
	return w.request(object{"Hook": object{"token": token}})
}

func (w *Workflow) RetryingStep(name string, input any, retries uint32, delayMS uint64) *Future {
	return w.request(object{"RetryingStep": object{
		"name": name, "input": input, "max_retries": retries, "delay_ms": delayMS,
	}})
}

type program func(*Workflow) any

type Session struct {
	core  bridge
	guest *Workflow
	next  func() (any, bool)
	stop  func()
}

func newSession(newBridge factory, fn program) *Session {
	core := newBridge()
	b, typed := core.(typedBridge)
	s := newGuest(fn, typed && b.RequiresWorker())
	s.core = core
	return s
}

func newGuest(fn program, worker bool) *Session {
	w := &Workflow{waiting: make(map[uint32]*Future)}
	pull := iter.Pull[any]
	if worker {
		pull = callbackPull
	}
	next, stop := pull(func(yield func(any) bool) {
		defer func() {
			if p := recover(); p != nil && p != (discarded{}) {
				panic(p)
			}
		}()
		w.yield = yield
		result := fn(w)
		if result == nil {
			result = object{"$workflow": "null"}
		}
		yield(result)
	})
	return &Session{guest: w, next: next, stop: stop}
}

// iter.Pull must resume with the same internal OS thread locks it had at
// creation. A cgo callback introduces an extra lock. Use one parked Go
// goroutine for that transport, with the same yield and shutdown contract.
func callbackPull(seq iter.Seq[any]) (func() (any, bool), func()) {
	type answer struct{ value, failure any }
	resume := make(chan struct{})
	answers := make(chan answer)
	go func() {
		defer close(answers)
		defer func() {
			if p := recover(); p != nil {
				answers <- answer{failure: p}
			}
		}()
		if _, ok := <-resume; !ok {
			return
		}
		seq(func(value any) bool {
			answers <- answer{value: value}
			_, ok := <-resume
			return ok
		})
	}()
	next := func() (any, bool) {
		select {
		case <-answers:
			return nil, false
		case resume <- struct{}{}:
		}
		a, ok := <-answers
		if a.failure != nil {
			panic(a.failure)
		}
		return a.value, ok
	}
	return next, func() {
		close(resume)
		for range answers {
		}
	}
}

func (s *Session) Close() {
	if s.core == nil {
		return
	}
	s.stop()
	s.core.Close()
	s.core = nil
}

func (s *Session) activate(a activation) reply {
	w := s.guest
	w.firstID, w.NowMS = a.FirstID, a.Turn.Now
	w.calls = make([]object, 0)
	for _, job := range a.Turn.Jobs {
		f := w.waiting[job.ID]
		if tag, ok := job.Value.(object); ok && tag["$workflow"] == "null" {
			job.Value = nil
		}
		f.ready, f.value = true, reviveExtensions(job.Value)
		delete(w.waiting, job.ID)
	}
	result, ok := s.next()
	if !ok {
		panic("activation after workflow exit")
	}
	// Transfer the calls to the driver. A suspended guest should not pin the
	// last activation's outbound payloads while waiting for its next turn.
	calls := w.calls
	w.calls = nil
	return reply{Calls: calls, Result: result}
}

func (s *Session) Deliver(history []Record, turn object) (Record, error) {
	if s.core == nil {
		return Record{}, fmt.Errorf("session closed")
	}
	if history == nil {
		history = []Record{}
	}
	input := object{"Deliver": object{"history": history, "turn": turn}}
	typed, callbacks := s.core.(typedBridge)
	for {
		data, err := cbor.Marshal([]any{2, input})
		if err != nil {
			return Record{}, err
		}
		var frame []byte
		if callbacks {
			frame, err = typed.Drive(data, s.activate)
		} else {
			frame, err = s.core.Advance(data)
		}
		if err != nil {
			return Record{}, err
		}
		if len(frame) < 2 {
			return Record{}, fmt.Errorf("empty core frame")
		}
		switch frame[0] {
		case 'G':
			var job struct{ Activate activation }
			if err := controlDecoder.Unmarshal(frame[1:], &job); err != nil {
				return Record{}, err
			}
			for _, job := range job.Activate.Turn.Jobs {
				if tag, ok := job.Value.(object); ok && tag["$workflow"] == "frame" {
					return Record{}, fmt.Errorf("opaque frame requires its owning codec")
				}
			}
			input = object{"Reply": s.activate(job.Activate)}
		case 'H':
			var record Record
			if err := controlDecoder.Unmarshal(frame[1:], &record); err != nil {
				return Record{}, err
			}
			return record, nil
		case 'E':
			return Record{}, fmt.Errorf("core: %s", frame[1:])
		default:
			return Record{}, fmt.Errorf("unknown core frame")
		}
	}
}
