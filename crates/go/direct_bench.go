//go:build native && local && cgo

package main

import (
	"io"
	"os"
	"time"

	"github.com/fxamacker/cbor/v2"
)

type trial struct {
	Directory string    `json:"directory"`
	Request   Delivery  `json:"request"`
	Direct    bool      `json:"direct"`
	Prime     *Delivery `json:"prime"`
	Retained  bool      `json:"retained"`
}

func requestLocal[T any](world localWorld, fields object) T {
	data := must(cbor.Marshal(fields))
	frame := must(world.Request(append([]byte{'W', 1}, data...)))
	var response T
	if err := controlDecoder.Unmarshal(frame, &response); err != nil {
		panic(err)
	}
	return response
}

func localProgram(w *Workflow, input any) any {
	switch v := input.(type) {
	case string:
		return w.Step("store", w.Hook(v).Await()).Await()
	case int64:
		var value int32
		for range v {
			value = w.Step("next", value).Integer()
		}
		w.Sleep(0)
		return w.Step("save", value).Await()
	default:
		panic("unexpected workflow argument")
	}
}

// The comparison uses native pull on both paths. This path intentionally
// materializes the snapshot in Go and returns the record to Rust for commit.
func explicitDelivery(world *sqliteWorld, req Delivery, opaque bool) Committed {
	state := requestLocal[struct {
		Seq     uint64   `json:"seq"`
		Now     uint64   `json:"now_ms"`
		History []Record `json:"history"`
		Input   any      `json:"input"`
	}](world, object{"op": "load", "run_id": req.RunID})
	create := nativePull
	if opaque {
		create = nativePullOpaque
	}
	s := newSession(create, func(w *Workflow) any { return localProgram(w, state.Input) })
	defer s.Close()
	record := must(s.Deliver(state.History, object{"now_ms": state.Now, "jobs": req.Jobs}))
	cursor := requestLocal[Cursor](world, object{"op": "commit", "run_id": req.RunID, "expected_seq": state.Seq, "record": record})
	return Committed{cursor, record.Effects, record.Result, record.Terminal}
}

func runTrial(t trial, key []byte, receipt any) object {
	world := must(openLocal(t.Directory)).(*sqliteWorld)
	defer world.Close()
	// The configure request expects a fixed-length integer array.
	material := make([]int, len(key))
	for i, b := range key {
		material[i] = int(b)
	}
	requestLocal[object](world, object{"op": "configure", "key": material, "compression": "zstd", "format": "cbor"})
	if receipt != nil {
		requestLocal[object](world, object{"op": "resume", "run_id": t.Request.RunID, "token": "document", "resume_id": "approval", "value": receipt})
	}
	opaque := t.Request.WorkflowName == "archive"
	if t.Prime != nil {
		s := world.Session(localProgram, opaque)
		defer s.Close()
		prior := must(s.Deliver(*t.Prime))
		if prior.Cursor.Seq != *t.Request.ExpectedSeq {
			panic("priming decision reached the wrong cursor")
		}
		if t.Retained {
			start := time.Now()
			outcome := must(s.Deliver(t.Request))
			return object{"outcome": outcome, "ns": time.Since(start).Nanoseconds()}
		}
		if err := s.Close(); err != nil {
			panic(err)
		}
	}
	start := time.Now()
	var outcome Committed
	if t.Direct {
		outcome = must(world.Deliver(t.Request, localProgram, opaque))
	} else {
		outcome = explicitDelivery(world, t.Request, opaque)
	}
	return object{"outcome": outcome, "ns": time.Since(start).Nanoseconds()}
}

func init() {
	runDirect = func() {
		var cfg struct {
			Key     []byte  `json:"key"`
			Receipt any     `json:"receipt"`
			Trials  []trial `json:"trials"`
		}
		if err := controlDecoder.Unmarshal(must(io.ReadAll(os.Stdin)), &cfg); err != nil {
			panic(err)
		}
		rows := make([]object, 0, len(cfg.Trials))
		for _, t := range cfg.Trials {
			rows = append(rows, runTrial(t, cfg.Key, cfg.Receipt))
		}
		must(os.Stdout.Write(must(cbor.Marshal(rows))))
	}
}
