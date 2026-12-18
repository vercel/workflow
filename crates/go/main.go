// Benchmark host for the shared turn protocol. Run from crates/go.
package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/fxamacker/cbor/v2"
	"github.com/tetratelabs/wazero"
)

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func decode[T any](data []byte) T {
	var v T
	if err := json.Unmarshal(data, &v); err != nil {
		panic(err)
	}
	return v
}

func fixture[T any](name string) T {
	data := decode[any](must(os.ReadFile("../sdk/fixtures/" + name + ".json")))
	var result T
	if err := controlDecoder.Unmarshal(must(cbor.Marshal(fixtureValue(data))), &result); err != nil {
		panic(err)
	}
	return result
}

// JSON fixtures escape byte strings and conflate integers and floats.
// Restore native types at the fixture boundary, outside the timed path.
func fixtureValue(raw any) any {
	switch v := raw.(type) {
	case object:
		if v["$workflow"] == "bytes" {
			return must(base64.StdEncoding.DecodeString(v["value"].(string)))
		}
		for key, item := range v {
			v[key] = fixtureValue(item)
		}
	case []any:
		for i, item := range v {
			v[i] = fixtureValue(item)
		}
	case float64:
		if float64(int64(v)) == v {
			return int64(v)
		}
	}
	return raw
}

func checkEqual(actual, expected any) {
	// Compare JSON values rather than object key order or whitespace.
	a := decode[any](must(json.Marshal(actual)))
	b := decode[any](must(json.Marshal(expected)))
	if !reflect.DeepEqual(a, b) {
		panic(fmt.Sprintf("got %v, want %v", a, b))
	}
}

func reverseJoin(w *Workflow) any {
	a, b := w.Step("lookup", 1), w.Step("lookup", 2)
	value := a.Integer()*100 + b.Integer()
	w.Sleep(1000)
	return w.Step("save", value+int32(w.NowMS)).Await()
}

func observe(w *Workflow) any {
	first, stop := w.Step("first", 1), w.Step("stop", 2)
	first.Await()
	var seen int32
	if stop.ready {
		seen = 1
	}
	return w.Step("save", seen).Await()
}

func control(w *Workflow) any {
	value := w.Hook("approval").Await()
	return w.RetryingStep("save", value, 1, 25).Await()
}

func store(w *Workflow) any {
	return w.Step("store", w.Hook("document").Await()).Await()
}

func verifyCuts(create factory, fn program, trace []Record) {
	for cut := range trace {
		func() {
			s := newSession(create, fn)
			defer s.Close()
			history := trace[:cut]
			for _, record := range trace[cut:] {
				checkEqual(must(s.Deliver(history, record.Turn)), record)
				history = nil
			}
		}()
	}
}

func verify(create factory, golden []Record) {
	verifyCuts(create, reverseJoin, golden)
	for _, trace := range fixture[map[string][]Record]("activation-boundaries") {
		verifyCuts(create, observe, trace)
	}
	for _, trace := range fixture[map[string][]Record]("control") {
		verifyCuts(create, control, trace)
	}
	for _, trace := range fixture[map[string][]Record]("payloads") {
		verifyCuts(create, store, trace)
	}
	changed := fixture[[]Record]("reverse-join")
	changed[0].Effects[0] = object{"Step": object{"id": 0, "name": "lookup", "input": 99}}
	s := newSession(create, reverseJoin)
	defer s.Close()
	if _, err := s.Deliver(changed[:3], golden[3].Turn); err == nil || !strings.Contains(err.Error(), "replay diverged") {
		panic(fmt.Sprintf("expected replay divergence, got %v", err))
	}
}

// The host runs the same lookup and save bodies as the JS and Python drivers.
func run(create factory, restore bool) []Record {
	s := newSession(create, reverseJoin)
	defer func() { s.Close() }()
	var log, history []Record
	var ready []object
	at := uint64(0)
	turn := object{"now_ms": 0, "jobs": []object{}}
	for {
		record := must(s.Deliver(history, turn))
		log = append(log, record)
		history = nil
		if record.Result != nil {
			return log
		}
		at += 10
		for _, effect := range record.Effects {
			if step, ok := effect["Step"].(object); ok {
				value := step["input"].(int64)
				if step["name"] == "lookup" {
					value += 10
				}
				ready = append(ready, object{"Step": object{"id": step["id"], "value": value}})
			} else if arm, ok := effect["Arm"].(object); ok {
				at = uint64(arm["deadline_ms"].(int64))
				ready = append(ready, object{"Timer": object{"id": arm["id"]}})
				if restore {
					s.Close()
					s = newSession(create, reverseJoin)
					history = log
				}
			} else {
				panic("unexpected effect")
			}
		}
		// Resolve the second lookup before the first.
		turn = object{"now_ms": at, "jobs": ready[len(ready)-1:]}
		ready = ready[:len(ready)-1]
	}
}

type binding struct {
	name   string
	create factory
}

func main() {
	path := flag.String("wasm", "", "compiled core WASM")
	pass := flag.Bool("forward", false, "forward an unknown extension through a workflow")
	dir := flag.String("data-dir", "", "Local World directory for the approval example (-tags local)")
	check := flag.Bool("check", false, "verify without timing")
	history := flag.Bool("history", false, "measure sequential prefixes")
	cases := flag.Bool("native-cases", false, "benchmark matched native replay from stdin")
	direct := flag.Bool("direct", false, "run a direct SQLite handoff or benchmark from stdin")
	flag.Parse()
	if *direct {
		if runDirect == nil {
			panic("direct delivery requires -tags native,local and cgo")
		}
		runDirect()
		return
	}
	if *cases {
		if native == nil {
			panic("native-cases requires cgo and -tags native")
		}
		rounds := 30
		if raw := os.Getenv("BENCH_ITERATIONS"); raw != "" {
			rounds = must(strconv.Atoi(raw))
		}
		if *check {
			rounds = 1
		}
		measureNativeCases(rounds)
		return
	}
	ctx := context.Background()
	rt := wazero.NewRuntime(ctx)
	defer rt.Close(ctx)
	bindings := []binding{{"go-wazero", must(compile(ctx, rt, must(os.ReadFile(*path))))}}
	if *dir != "" {
		if openLocal == nil {
			panic("SQLite support requires cgo and -tags local")
		}
		world := must(openLocal(*dir))
		defer world.Close()
		resumeApproval(bindings[0].create, world)
		return
	}
	if native != nil {
		bindings = append(bindings, binding{"go-cgo", native}, binding{"go-typed", nativeHandles}, binding{"go-pull", nativePull})
	}
	if *pass {
		if nativeOpaque != nil {
			bindings = append(bindings, binding{"go-opaque", nativeOpaque}, binding{"go-pull-opaque", nativePullOpaque})
		}
		input := must(io.ReadAll(os.Stdin))
		var output []byte
		for _, b := range bindings {
			output = forward(b.create, input)
			if !bytes.Equal(output, input) {
				panic("unknown extension changed during forwarding")
			}
		}
		must(os.Stdout.Write(output))
		return
	}
	golden := fixture[[]Record]("reverse-join")
	for _, b := range bindings {
		verify(b.create, golden)
	}
	samples := []object{}
	if *history {
		sizes := os.Getenv("BENCH_LOG_SIZES")
		if sizes == "" {
			sizes = "0,100,1000,2000"
		}
		rounds := 5
		if raw := os.Getenv("BENCH_ITERATIONS"); raw != "" {
			rounds = must(strconv.Atoi(raw))
		}
		if *check {
			rounds = 1
		}
		for _, raw := range strings.Split(sizes, ",") {
			n := must(strconv.Atoi(raw))
			if rounds < 1 || n < 0 || n > 100000 {
				panic("invalid benchmark dimensions")
			}
			samples = append(samples, measureHistory(n, rounds, bindings)...)
		}
	} else {
		rounds := 36
		if *check {
			rounds = 1
		}
		for i := 0; i < rounds; i++ {
			slices.Reverse(bindings)
			for _, restore := range []bool{false, true} {
				for _, b := range bindings {
					start := time.Now()
					trace := run(b.create, restore)
					ns := time.Since(start).Nanoseconds()
					checkEqual(trace, golden)
					if i >= 6 {
						samples = append(samples, object{"name": b.name, "restore": restore, "ns": ns})
					}
				}
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(object{"go": runtime.Version(), "cgo": native != nil, "samples": samples}); err != nil {
		panic(err)
	}
}
