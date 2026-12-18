package main

import (
	"context"
	"fmt"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// The response is borrowed until the next Advance or Close. One bridge per run.
type bridge interface {
	Advance([]byte) ([]byte, error)
	Close()
}

type factory func() bridge

// Callbacks may only use the borrowed Rust handles during this activation.
type typedBridge interface {
	bridge
	Drive([]byte, func(activation) reply) ([]byte, error)
	RequiresWorker() bool
}

type wasmSession struct {
	ctx                      context.Context
	module                   api.Module
	reserve, advance, output api.Function
}

func compile(ctx context.Context, rt wazero.Runtime, binary []byte) (factory, error) {
	compiled, err := rt.CompileModule(ctx, binary)
	if err != nil {
		return nil, err
	}
	config := wazero.NewModuleConfig().WithName("")
	return func() bridge {
		m, err := rt.InstantiateModule(ctx, compiled, config)
		if err != nil {
			panic(err)
		}
		return &wasmSession{
			ctx: ctx, module: m,
			reserve: m.ExportedFunction("reserve"),
			advance: m.ExportedFunction("advance"),
			output:  m.ExportedFunction("output"),
		}
	}, nil
}

func (s *wasmSession) Advance(data []byte) ([]byte, error) {
	ptr, err := s.reserve.Call(s.ctx, uint64(len(data)))
	if err != nil {
		return nil, err
	}
	if !s.module.Memory().Write(uint32(ptr[0]), data) {
		return nil, fmt.Errorf("WASM input outside memory")
	}
	size, err := s.advance.Call(s.ctx)
	if err != nil {
		return nil, err
	}
	start, err := s.output.Call(s.ctx)
	if err != nil {
		return nil, err
	}
	frame, ok := s.module.Memory().Read(uint32(start[0]), uint32(size[0]))
	if !ok {
		return nil, fmt.Errorf("WASM output outside memory")
	}
	return frame, nil
}

func (s *wasmSession) Close() { s.module.Close(s.ctx) }

// Set only by the optional cgo build. The portable binary needs no C toolchain.
var native factory
var nativeHandles factory
var nativeOpaque factory
var nativePull factory
var nativePullOpaque factory
