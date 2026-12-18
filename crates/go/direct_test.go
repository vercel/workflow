//go:build native && local && cgo

package main

import (
	"strings"
	"testing"
)

func TestDirectDeliveryFencesAReceiptDuringReplay(t *testing.T) {
	t.Run("cold", func(t *testing.T) { raceReceipt(t, false) })
	t.Run("retained", func(t *testing.T) { raceReceipt(t, true) })
}

func raceReceipt(t *testing.T, retained bool) {
	world := must(openLocal(t.TempDir())).(*sqliteWorld)
	defer world.Close()
	started := requestLocal[object](world, object{"op": "start", "workflow_name": "sum", "input": 1})
	req := Delivery{RunID: started["run_id"].(string), WorkflowName: "sum"}
	resume := func(token string, value int) {
		requestLocal[object](world, object{"op": "resume", "token": token, "resume_id": token, "run_id": req.RunID, "value": value})
	}
	race := true
	program := func(w *Workflow, argument any) any {
		first, second := w.Hook("first"), w.Hook("second")
		a := first.Integer()
		if race {
			// Same connection, while the caller is suspended in the pull loop.
			// This only advances the full sequence, not the in-band sequence.
			resume("second", 30)
			return w.Step("orphan", a).Await()
		}
		return w.Step("save", a+second.Integer()+int32(argument.(int64))).Await()
	}
	session := world.Session(program, false)
	initial := must(session.Deliver(req))
	if !retained {
		if err := session.Close(); err != nil {
			t.Fatal(err)
		}
		session = world.Session(program, false)
	}
	defer session.Close()
	resume("first", 11)
	req.Jobs = []object{{"receipt": 0}}
	stale, err := session.Deliver(req)
	if err == nil || !strings.Contains(err.Error(), "stale log position") || len(stale.Effects) != 0 {
		t.Fatalf("stale decision escaped: %+v, %v", stale, err)
	}
	load := func() object { return requestLocal[object](world, object{"op": "load", "run_id": req.RunID}) }
	state := load()
	if state["seq_in_band"] != int64(initial.Cursor.InBand) || len(state["receipts"].([]any)) != 2 || len(state["history"].([]any)) != 1 {
		t.Fatal("receipt lost or stale turn committed")
	}
	race = false
	req.Jobs = []object{{"receipt": 1}, {"receipt": 0}}
	if _, err := session.Deliver(req); err == nil || !strings.Contains(err.Error(), "closed") {
		t.Fatal("guest survived a commit conflict")
	}
	save := must(world.Deliver(req, program, false))
	checkEqual(save.Effects, []object{{"Step": object{"id": 2, "name": "save", "input": 42}}})
	turn := load()["history"].([]any)[1].(object)["turn"].(object)
	checkEqual(turn["jobs"], []object{{"Hook": object{"id": 1, "value": 30}}, {"Hook": object{"id": 0, "value": 11}}})
}

func TestRetainedRetryAndTerminalCleanup(t *testing.T) {
	world := must(openLocal(t.TempDir())).(*sqliteWorld)
	defer world.Close()
	start := requestLocal[object](world, object{"op": "start", "workflow_name": "retry", "input": 7})
	req := Delivery{RunID: start["run_id"].(string), WorkflowName: "retry"}
	starts, exits := 0, 0
	session := world.Session(func(w *Workflow, input any) any {
		starts++
		defer func() { exits++ }()
		return w.RetryingStep("save", input, 1, 0).Await()
	}, false)
	defer session.Close()
	must(session.Deliver(req))
	deliver := func(job object) Committed {
		req.Jobs = []object{job}
		return must(session.Deliver(req))
	}
	failed := deliver(object{"AttemptFailed": object{"id": 0, "attempt": 1, "reason": "busy", "retryable": true}})
	if failed.Effects[0]["RetryAt"] == nil || starts != 1 || exits != 0 {
		t.Fatal("failed attempt did not leave the original coroutine suspended")
	}
	retry := deliver(object{"RetryDue": object{"id": 0, "attempt": 2}})
	attempt := retry.Effects[0]["Attempt"].(object)
	if attempt["step"].(object)["input"] != int64(7) || attempt["attempt"] != int64(2) {
		t.Fatal("lost retry input or attempt number")
	}
	done := deliver(object{"AttemptSucceeded": object{"id": 0, "attempt": 2, "value": nil}})
	checkEqual(done.Result, object{"$workflow": "null"})
	if starts != 1 || exits != 1 {
		t.Fatalf("coroutine started %d times, exited %d times", starts, exits)
	}
	if _, err := session.Deliver(req); err == nil || !strings.Contains(err.Error(), "closed") {
		t.Fatal("completed-null session remained open")
	}
}

func TestRetainedSessionRejectsCompetingDecision(t *testing.T) {
	dir := t.TempDir()
	world := must(openLocal(dir)).(*sqliteWorld)
	defer world.Close()
	other := must(openLocal(dir)).(*sqliteWorld)
	defer other.Close()
	start := requestLocal[object](world, object{"op": "start", "workflow_name": "sequence", "input": 1})
	req := Delivery{RunID: start["run_id"].(string), WorkflowName: "sequence"}
	exits := 0
	session := world.Session(func(w *Workflow, input any) any {
		defer func() { exits++ }()
		return localProgram(w, input)
	}, false)
	defer session.Close()
	must(session.Deliver(req))
	req.Jobs = []object{{"Step": object{"id": 0, "value": 1}}}
	must(other.Deliver(req, localProgram, false))
	req.Jobs = []object{{"Timer": object{"id": 1}}}
	if _, err := session.Deliver(req); err == nil || !strings.Contains(err.Error(), "stale retained") || exits != 1 {
		t.Fatalf("stale coroutine was not discarded: %v", err)
	}
	recovered := world.Session(localProgram, false)
	defer recovered.Close()
	save := must(recovered.Deliver(req))
	checkEqual(save.Effects, []object{{"Step": object{"id": 2, "name": "save", "input": 1}}})
	req.Jobs = []object{{"Cancel": object{}}}
	end := must(recovered.Deliver(req))
	if end.Terminal != "Cancelled" || len(end.Effects) != 0 {
		t.Fatalf("unexpected cancel decision: %+v", end)
	}
	if _, err := recovered.Deliver(req); err == nil || !strings.Contains(err.Error(), "closed") {
		t.Fatal("cancelled session remained open")
	}
}

func TestDirectAbandonedPullDoesNotCommit(t *testing.T) {
	world := must(openLocal(t.TempDir())).(*sqliteWorld)
	defer world.Close()
	start := requestLocal[object](world, object{"op": "start", "workflow_name": "fail", "input": 1})
	req := Delivery{RunID: start["run_id"].(string), WorkflowName: "fail"}
	if _, err := world.Deliver(req, func(*Workflow, any) any { panic("failed guest") }, false); err == nil {
		t.Fatal("missing guest failure")
	}
	state := requestLocal[object](world, object{"op": "load", "run_id": req.RunID})
	if state["seq"] != int64(1) || state["status"] != "pending" {
		t.Fatal("abandoned delivery changed the log")
	}
}
