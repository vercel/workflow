package main

import (
	"encoding/json"
	"os"

	"github.com/fxamacker/cbor/v2"
)

type localWorld interface {
	Request([]byte) ([]byte, error)
	Close()
}

// Only the local build links SQLite. The standalone wazero runner stays pure Go.
var openLocal func(string) (localWorld, error)
var runDirect func()

// Resume the approval run by receipt, then recover from the shared log. The
// process exits after the save step is committed, before executing its body.
func resumeApproval(create factory, world localWorld) {
	request := func(fields object) []byte {
		return must(world.Request(append([]byte{'W', 1}, must(cbor.Marshal(fields))...)))
	}
	var input struct {
		RunID    string `json:"run_id"`
		ResumeID string `json:"resume_id"`
		Value    int32  `json:"value"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		panic(err)
	}
	request(object{"op": "resume", "run_id": input.RunID, "token": "approval", "resume_id": input.ResumeID, "value": input.Value})
	var state struct {
		Seq      uint64   `json:"seq"`
		Now      uint64   `json:"now_ms"`
		Input    int32    `json:"input"`
		History  []Record `json:"history"`
		Receipts []object `json:"receipts"`
	}
	if err := controlDecoder.Unmarshal(request(object{"op": "load", "run_id": input.RunID}), &state); err != nil {
		panic(err)
	}
	if len(state.Receipts) == 0 {
		// Already consumed on a prior delivery.
		return
	}
	s := newSession(create, func(w *Workflow) any {
		adjustment := w.Hook("approval").Integer()
		return w.Step("save", state.Input+adjustment).Await()
	})
	defer s.Close()
	turn := object{"now_ms": state.Now, "jobs": state.Receipts}
	record := must(s.Deliver(state.History, turn))
	request(object{"op": "commit", "run_id": input.RunID, "expected_seq": state.Seq, "record": record})
}
