# /// script
# requires-python = ">=3.12"
# dependencies = ["wasmtime==51.0.0", "cbor2==6.3.0"]
# ///
"""Apply a fee to a JS invoice through both Rust bindings."""

import sys
from dataclasses import dataclass, replace
from pathlib import Path

from workflow_sdk import Extensions, PayloadCodec, Session, Typed, Wasm, native_module


@dataclass
class Invoice:
    cents: int
    lines: list

    def add(self, cents):
        return replace(self, cents=self.cents + cents)


async def charge(cx):
    invoice = await cx.hook("invoice")
    assert isinstance(invoice, Invoice)
    return invoice.add(5)


def verify(core, frame):
    registry = Extensions()
    registry.register(
        "com.example.Invoice",
        1,
        Invoice,
        lambda obj: {"lines": obj.lines, "cents": obj.cents},
        lambda data: Invoice(**data),
    )
    codec = PayloadCodec(core(), registry)
    value = codec.decode(frame)
    assert value.cents == 1225 and codec.encode(value) == frame
    assert isinstance(value.lines[-1]["contents"], bytes)
    assert len(value.lines[-1]["contents"]) == 65536
    assert codec.decode_bytes(codec.encode_bytes(b"\x00\xff")) == b"\x00\xff"
    with Session(core, charge, registry) as session:
        session.deliver([], {"now_ms": 0, "jobs": []})
        done = session.deliver(
            [],
            {
                "now_ms": 1,
                "jobs": [{"Hook": {"id": 0, "value": registry.reduce(value)}}],
            },
        )
    result = registry.revive(done["result"])
    assert result.cents == 1230
    return codec.encode(result)


if __name__ == "__main__":
    frame = sys.stdin.buffer.read()
    create = native_module(Path(sys.argv[1])).Session
    native = verify(create, frame)
    assert verify(Typed(create), frame) == native
    wasm = verify(Wasm(Path(sys.argv[2])), frame)
    assert wasm == native
    sys.stdout.buffer.write(native)
