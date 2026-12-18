# Run from the repository root: make -f crates/dylink/Makefile
SRC := crates/dylink
OUT := target/workflow-dylink
WASI_SDK ?= $(OUT)/wasi-sdk
QUICKJS_NG ?= $(OUT)/include
NIGHTLY := nightly-2026-02-18
CC := $(WASI_SDK)/bin/clang
LD := $(WASI_SDK)/bin/wasm-ld
CFLAGS := --target=wasm32-wasip1 -Wall -Werror -O2
SOFLAGS := --experimental-pic --shared --no-entry --Bsymbolic \
           --no-export-dynamic --allow-undefined --strip-all
LIB := $(OUT)/cargo/wasm32-unknown-unknown/workflow-bench/libworkflow_core_bridge.a

.PHONY: all check-tools FORCE
all: $(OUT)/workflow.so $(OUT)/quickjs.so $(OUT)/reactor.wasm

check-tools:
	@test "$$(head -1 "$(WASI_SDK)/VERSION")" = "32.0" || (echo 'Expected WASI SDK 32.0' >&2; exit 1)
	@node -e "const b=require('node:fs').readFileSync(process.argv[1]); if(require('node:crypto').createHash('sha256').update(b).digest('hex') !== '6d3879c856551653a1c64fabe52d6d07dc84e97bac3df45848df626702fc30de') throw Error('Expected quickjs-ng d7215b0ad3 header')" "$(QUICKJS_NG)/quickjs.h"
	@mkdir -p $(OUT)

# All object files, including Rust std, must be position independent. Keep
# this build separate from the stable toolchain and standalone WASM module.
$(LIB): FORCE | check-tools
	CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="-Crelocation-model=pic -Cpanic=abort -Ctarget-feature=+mutable-globals" \
	CARGO_PROFILE_WORKFLOW_BENCH_LTO=false CARGO_PROFILE_WORKFLOW_BENCH_STRIP=none \
	cargo +$(NIGHTLY) rustc --locked --target-dir $(OUT)/cargo \
	  --profile workflow-bench --target wasm32-unknown-unknown \
	  -Zbuild-std=std,panic_abort -p workflow-core-bridge \
	  --no-default-features --features dylink --lib --crate-type staticlib

$(OUT)/%.o: $(SRC)/%.c $(SRC)/api.h | check-tools
	"$(CC)" $(CFLAGS) -fPIC -I"$(QUICKJS_NG)" -c $< -o $@

$(OUT)/workflow.so: $(OUT)/publish.o $(LIB)
	"$(LD)" $(SOFLAGS) --export=workflow_provider_init --export=workflow_api_v1 -o $@ $^

$(OUT)/quickjs.so: $(OUT)/quickjs.o $(OUT)/values.o
	"$(LD)" $(SOFLAGS) --export=qjs_ext_workflow_init -o $@ $^

$(OUT)/reactor.wasm: $(SRC)/reactor.c $(SRC)/api.h | check-tools
	"$(CC)" $(CFLAGS) -mexec-model=reactor -Wl,--export-table,--growable-table,--export=__stack_pointer \
	  -Wl,--export=malloc,--export=calloc,--export=free,--export=realloc \
	  -Wl,--export=bind_workflow,--export=deliver,--export=forward_delivery,--export=output,--export=close_workflow,--strip-all \
	  $< -o $@
