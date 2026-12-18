package main

import (
	"encoding/json"
	"io"
	"os"
	"reflect"
	"slices"
	"time"
)

func sequential(n int) program {
	return func(w *Workflow) any {
		var v int32
		for range n {
			v = w.Step("next", v).Integer()
		}
		w.Sleep(1000)
		return w.Step("save", v).Await()
	}
}

func measureHistory(n, rounds int, bindings []binding) []object {
	workflow := sequential(n)
	expected := make([]Record, n+1)
	for i := range expected {
		jobs := []object{}
		if i > 0 {
			jobs = append(jobs, object{"Step": object{"id": i - 1, "value": i}})
		}
		effect := object{"Step": object{"id": i, "name": "next", "input": i}}
		if i == n {
			effect = object{"Arm": object{"id": n, "deadline_ms": n + 1000}}
		}
		expected[i] = Record{
			Turn:    object{"now_ms": i, "jobs": jobs},
			Effects: []object{effect},
		}
	}
	timer := object{"now_ms": n + 1000, "jobs": []object{{"Timer": object{"id": n}}}}
	save := Record{Turn: timer, Effects: []object{{"Step": object{"id": n + 1, "name": "save", "input": n}}}}
	var samples []object
	for i := 0; i <= rounds; i++ {
		slices.Reverse(bindings)
		for _, b := range bindings {
			records := make([]Record, len(expected))
			start := time.Now()
			live := newSession(b.create, workflow)
			setup := time.Since(start)
			records[0] = must(live.Deliver(nil, expected[0].Turn))
			start = time.Now()
			for j := 1; j <= n; j++ {
				records[j] = must(live.Deliver(nil, expected[j].Turn))
			}
			prefix := time.Since(start)
			start = time.Now()
			retained := must(live.Deliver(nil, timer))
			resume := time.Since(start)
			live.Close()
			fresh := newSession(b.create, workflow)
			start = time.Now()
			recovered := must(fresh.Deliver(records, timer))
			replay := time.Since(start)
			fresh.Close()
			// Compare only after timing. Decoding both complete logs for comparison
			// just before replay can put a large GC cycle in the timed interval.
			checkEqual(retained, save)
			checkEqual(recovered, save)
			checkEqual(records, expected)
			if i > 0 {
				samples = append(samples, object{
					"name": b.name, "size": n,
					"setupNs": setup.Nanoseconds(), "prefixNs": prefix.Nanoseconds(),
					"retainedNs": resume.Nanoseconds(), "replayNs": replay.Nanoseconds(),
				})
			}
		}
	}
	return samples
}

// Consume exactly the same prebuilt histories as the Python benchmark.
func measureNativeCases(rounds int) {
	var cases []struct {
		Name     string   `json:"name"`
		Steps    *int     `json:"steps"`
		History  []Record `json:"history"`
		Expected Record   `json:"expected"`
	}
	if err := controlDecoder.Unmarshal(must(io.ReadAll(os.Stdin)), &cases); err != nil {
		panic(err)
	}
	var samples []object
	for _, test := range cases {
		fn := store
		bindings := []binding{{"cbor", native}, {"callback", nativeHandles}, {"pull", nativePull}}
		if test.Steps != nil {
			fn = sequential(*test.Steps)
		} else {
			bindings = append(bindings, binding{"callback-opaque", nativeOpaque}, binding{"pull-opaque", nativePullOpaque})
		}
		for i := -5; i < rounds; i++ {
			for j := range bindings {
				b := bindings[(j+i+5)%len(bindings)]
				s := newSession(b.create, fn)
				start := time.Now()
				actual := must(s.Deliver(test.History, test.Expected.Turn))
				elapsed := time.Since(start)
				s.Close()
				if !reflect.DeepEqual(actual, test.Expected) {
					panic("unexpected " + test.Name + " result via " + b.name)
				}
				if i >= 0 {
					samples = append(samples, object{"name": test.Name, "binding": b.name, "ns": elapsed.Nanoseconds()})
				}
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(samples); err != nil {
		panic(err)
	}
}
