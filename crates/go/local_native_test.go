//go:build local && cgo

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalWorldResponseLifetime(t *testing.T) {
	dir := t.TempDir()
	w, err := openLocal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	start, err := w.Request([]byte(`{"op":"start","workflow_name":"test","input":-1}`))
	if err != nil {
		t.Fatal(err)
	}
	copyOfStart := bytes.Clone(start)
	var run struct {
		ID string `json:"run_id"`
	}
	if err := json.Unmarshal(start, &run); err != nil || run.ID == "" {
		t.Fatalf("invalid start response: %s", start)
	}
	if _, err := w.Request([]byte(`{"op":"invalid"}`)); err == nil {
		t.Fatal("bad request succeeded")
	}
	list := []byte(`{"op":"active_runs"}`)
	active, err := w.Request(list)
	if err != nil || !bytes.Contains(active, []byte(run.ID)) {
		t.Fatalf("connection unusable after error: %s, %v", active, err)
	}
	w.Close()
	if _, err := w.Request(list); err == nil {
		t.Fatal("closed handle accepted a request")
	}
	if !bytes.Equal(start, copyOfStart) {
		t.Fatal("response aliased the reused Rust buffer")
	}
}

func TestLocalWorldOpenError(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "runs"), 0700); err != nil {
		t.Fatal(err)
	}
	if w, err := openLocal(dir); err == nil {
		w.Close()
		t.Fatal("accepted legacy data directory")
	}
}
