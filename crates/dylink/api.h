// Shared C callback ABI. The side module table below is specific to wasm32.
#pragma once
#include <stddef.h>
#include <stdint.h>

typedef struct WorkflowSession WorkflowSession;
typedef struct ReplySink ReplySink;
typedef struct {
    uint32_t id;
    int32_t value;
    uint32_t present;
} Resolution;
typedef int (*Activate)(void *, uint32_t, double, const Resolution *, size_t, ReplySink *);
// Handle IDs and borrowed spans are scoped to one synchronous activation.
// A consumer may forward a root handle directly without materializing it.
typedef struct PayloadScope PayloadScope;
typedef int (*ActivateHandles)(void *, uint32_t, double, const Resolution *,
                               size_t, ReplySink *, PayloadScope *);
enum ValueKind { V_NULL, V_BOOL, V_NUMBER, V_TEXT, V_BYTES, V_ARRAY, V_OBJECT };
typedef struct {
    uint32_t kind;
    size_t len;          // byte length, array length, or number of object pairs
    const uint8_t *data; // text/bytes only, borrowed and never retained
    int32_t first;       // arrays: child IDs; objects: alternating key/value IDs
    double number;
} ValueView;
#ifdef __wasm32__
typedef struct {
    uint32_t version;
    size_t size;
    WorkflowSession *(*open)(void);
    // Synchronous borrow in, ownership out. Release with the main heap's free.
    uint8_t *(*advance)(WorkflowSession *, const uint8_t *, size_t, size_t *);
    void (*close)(WorkflowSession *);
    // Borrow a subrange of a standalone Workflow CBOR byte-string frame.
    // NULL on malformed input. The caller retains the backing store.
    const uint8_t *(*bytes_view)(const uint8_t *, size_t, size_t *);
    // Experimental signed-word path. The callback may only use the reply
    // sink synchronously. NULL output indicates a pending guest exception.
    uint8_t *(*drive_words)(WorkflowSession *, const uint8_t *, size_t, size_t *,
                            void *, Activate);
    // kind: 0 result, 1 step, 2 sleep, 3 hook, 4 retrying step.
    int (*emit)(ReplySink *, uint32_t kind, const char *text, size_t text_len,
                int32_t value, uint32_t retries, double delay_ms);
    uint8_t *(*drive_handles)(WorkflowSession *, const uint8_t *, size_t, size_t *,
                              void *, ActivateHandles);
    int (*inspect)(PayloadScope *, int32_t handle, ValueView *);
    // Build one immutable reply value in postorder. Containers consume the
    // specified number of children or key/value pairs. Seal returns 0 on error.
    int (*push)(PayloadScope *, const ValueView *);
    int32_t (*seal)(PayloadScope *);
    int (*import_value)(const uint8_t *, size_t, void *,
                        void (*project)(void *, PayloadScope *, int32_t));
} WorkflowApi;

_Static_assert(sizeof(WorkflowApi) == 52, "expected wasm32 API layout");
_Static_assert(sizeof(Resolution) == 12, "expected wasm32 resolution layout");
_Static_assert(sizeof(ValueView) == 24, "expected wasm32 value view layout");

static inline int compatible(const WorkflowApi *api) {
    return api && api->version == 1 && api->size >= sizeof(WorkflowApi);
}
#endif
