// The only module that knows the QuickJS ABI. Each VM owns a fresh pair of
// side modules. Both pointers live in relocated memory, including on restore.
#include "api.h"
#include "quickjs.h"
#include <stdlib.h>

JSValue read_payload(JSContext *, const WorkflowApi *, PayloadScope *, int32_t);
int32_t write_payload(JSContext *, const WorkflowApi *, PayloadScope *, JSValueConst);

__attribute__((import_module("wasi_snapshot_preview1"),
               import_name("workflow_resolve_v1")))
extern const WorkflowApi *resolve(void);

static const WorkflowApi *api;
static WorkflowSession *session;
static bool driving_typed;
static ReplySink *current_sink;
static PayloadScope *current_scope;

typedef struct {
    JSContext *ctx;
    JSValue value;
} Projection;

static void project(void *opaque, PayloadScope *scope, int32_t id) {
    Projection *out = opaque;
    out->value = read_payload(out->ctx, api, scope, id);
}

static JSValue argument(JSContext *ctx, JSValueConst self,
                        int argc, JSValueConst *argv) {
    if (argc != 1) return JS_ThrowTypeError(ctx, "expected initial input");
    size_t len;
    const uint8_t *bytes = JS_GetUint8Array(ctx, &len, argv[0]);
    if (!bytes) return JS_EXCEPTION;
    Projection out = {ctx, JS_UNDEFINED};
    if (api->import_value(bytes, len, &out, project))
        return JS_ThrowTypeError(ctx, "invalid initial input");
    return out.value;
}

static void *resize(JSRuntime *rt, void *opaque, void *ptr, size_t len) {
    if (len) return realloc(ptr, len);
    free(ptr);
    return NULL;
}

// Consumes buffer. Construct the ArrayBuffer and view separately so ownership
// is unambiguous even if allocating either QuickJS object fails.
static JSValue view(JSContext *ctx, JSValue buffer, size_t offset, size_t len) {
    JSValue args[] = {buffer, JS_NewNumber(ctx, offset), JS_NewNumber(ctx, len)};
    JSValue value = JS_NewTypedArray(ctx, 3, args, JS_TYPED_ARRAY_UINT8);
    JS_FreeValue(ctx, buffer);
    return value;
}

static JSValue owned(JSContext *ctx, uint8_t *output, size_t len, uint8_t *route) {
    JSValue buffer = JS_NewArrayBuffer(ctx, output, len, 0, resize, NULL, false);
    if (JS_IsException(buffer)) {
        free(output);
        return JS_EXCEPTION;
    }
    if (route) *route = output[0];
    size_t skip = route && *route == 'G';
    return view(ctx, buffer, skip, len - skip);
}

// For the inner loop strip G from guest activations. H and E go to the host
// unchanged. A direct call (no route pointer) retains the whole frame.
static JSValue exchange(JSContext *ctx, JSValueConst frame, uint8_t *route) {
    if (!session || driving_typed) return JS_ThrowTypeError(ctx, "inactive workflow session");
    size_t input_len, len;
    uint8_t *input = JS_GetUint8Array(ctx, &input_len, frame);
    if (!input) return JS_EXCEPTION;
    // No callback into JS while the input is borrowed: JS could detach it.
    uint8_t *output = api->advance(session, input, input_len, &len);
    return owned(ctx, output, len, route);
}

static int drain(JSContext *ctx) {
    JSContext *job_ctx;
    int status;
    do {
        status = JS_ExecutePendingJob(JS_GetRuntime(ctx), &job_ctx);
    } while (status > 0);
    return status;
}

static JSValue advance(JSContext *ctx, JSValueConst self,
                       int argc, JSValueConst *argv) {
    if (argc != 1) return JS_ThrowTypeError(ctx, "expected one frame");
    return exchange(ctx, argv[0], NULL);
}

// Only delivery and commit cross the outer host boundary. The adapter owns
// QuickJS scheduling; the provider alone decides whether to activate again.
static JSValue drive(JSContext *ctx, JSValueConst self,
                     int argc, JSValueConst *argv) {
    if (argc != 3)
        return JS_ThrowTypeError(ctx, "expected delivery, activate and reply");
    JSValue input = JS_DupValue(ctx, argv[0]);
    for (;;) {
        uint8_t route;
        JSValue frame = exchange(ctx, input, &route);
        JS_FreeValue(ctx, input);
        if (JS_IsException(frame) || route != 'G') return frame;
        JSValue result = JS_Call(ctx, argv[1], JS_UNDEFINED, 1, &frame);
        JS_FreeValue(ctx, frame);
        if (JS_IsException(result)) return JS_EXCEPTION;
        JS_FreeValue(ctx, result);

        if (drain(ctx) < 0) return JS_EXCEPTION;
        input = JS_Call(ctx, argv[2], JS_UNDEFINED, 0, NULL);
        if (JS_IsException(input)) return JS_EXCEPTION;
    }
}

typedef struct {
    JSContext *ctx;
    JSValueConst activate;
    JSValueConst reply;
} Guest;

static int activate_typed(void *opaque, uint32_t first, double now,
                          const Resolution *jobs, size_t count, ReplySink *sink,
                          PayloadScope *scope) {
    Guest *guest = opaque;
    JSContext *ctx = guest->ctx;
    JSValue pairs = JS_NewArray(ctx);
    if (JS_IsException(pairs)) return -1;
    for (size_t i = 0; i < count; ++i) {
        if (JS_DefinePropertyValueUint32(ctx, pairs, i * 2,
                JS_NewNumber(ctx, jobs[i].id), JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, pairs);
            return -1;
        }
        JSValue value = JS_UNDEFINED;
        if (jobs[i].present) {
            value = scope ? read_payload(ctx, api, scope, jobs[i].value)
                          : JS_NewInt32(ctx, jobs[i].value);
        }
        if (JS_IsException(value) ||
            JS_DefinePropertyValueUint32(ctx, pairs, i * 2 + 1, value, JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, pairs);
            return -1;
        }
    }
    JSValue args[] = {JS_NewNumber(ctx, first), JS_NewNumber(ctx, now), pairs};
    JSValue result = JS_Call(ctx, guest->activate, JS_UNDEFINED, 3, args);
    JS_FreeValue(ctx, pairs);
    if (JS_IsException(result)) return -1;
    JS_FreeValue(ctx, result);
    if (drain(ctx) < 0) return -1;
    current_sink = sink;
    current_scope = scope;
    result = JS_Call(ctx, guest->reply, JS_UNDEFINED, 0, NULL);
    current_scope = NULL;
    current_sink = NULL;
    if (JS_IsException(result)) return -1;
    JS_FreeValue(ctx, result);
    return 0;
}

static int activate_words(void *opaque, uint32_t first, double now,
                          const Resolution *jobs, size_t count, ReplySink *sink) {
    return activate_typed(opaque, first, now, jobs, count, sink, NULL);
}

static JSValue emit(JSContext *ctx, JSValueConst self,
                    int argc, JSValueConst *argv) {
    int32_t kind, value = 0;
    uint32_t retries;
    double delay;
    if (!current_sink || argc != 5 || !JS_IsString(argv[1]) ||
        JS_ToInt32(ctx, &kind, argv[0]) ||
        JS_ToUint32(ctx, &retries, argv[3]) || JS_ToFloat64(ctx, &delay, argv[4]))
        return JS_ThrowTypeError(ctx, "invalid typed reply");
    if (current_scope) {
        if (kind == 0 || kind == 1 || kind == 4) {
            value = write_payload(ctx, api, current_scope, argv[2]);
            if (!value) return JS_EXCEPTION;
        }
    } else if (JS_ToInt32(ctx, &value, argv[2])) {
        return JS_EXCEPTION;
    }
    size_t len;
    const char *text = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!text) return JS_EXCEPTION;
    int status = api->emit(current_sink, kind, text, len, value, retries, delay);
    JS_FreeCString(ctx, text);
    if (status) return JS_ThrowTypeError(ctx, "rejected typed reply");
    return JS_UNDEFINED;
}

static JSValue drive_typed(JSContext *ctx, JSValueConst self,
                           int argc, JSValueConst *argv, int handles) {
    if (argc != 3 || driving_typed || !session)
        return JS_ThrowTypeError(ctx, "invalid typed delivery");
    size_t len, output_len;
    uint8_t *input = JS_GetUint8Array(ctx, &len, argv[0]);
    if (!input) return JS_EXCEPTION;
    Guest guest = {ctx, argv[1], argv[2]};
    driving_typed = true;
    uint8_t *output = handles
        ? api->drive_handles(session, input, len, &output_len, &guest, activate_typed)
        : api->drive_words(session, input, len, &output_len, &guest, activate_words);
    driving_typed = false;
    if (!output) return JS_EXCEPTION;
    return owned(ctx, output, output_len, NULL);
}

static JSValue bytes_view(JSContext *ctx, JSValueConst self,
                          int argc, JSValueConst *argv) {
    if (argc != 1) return JS_ThrowTypeError(ctx, "expected one frame");
    size_t input_len, len, offset;
    uint8_t *input = JS_GetUint8Array(ctx, &input_len, argv[0]);
    if (!input) return JS_EXCEPTION;
    const uint8_t *data = api->bytes_view(input, input_len, &len);
    if (!data) return JS_ThrowTypeError(ctx, "invalid byte-string frame");
    size_t skip = data - input;
    JSValue buffer = JS_GetTypedArrayBuffer(ctx, argv[0], &offset, NULL, NULL);
    if (JS_IsException(buffer)) return JS_EXCEPTION;
    return view(ctx, buffer, offset + skip, len);
}

static JSValue close_session(JSContext *ctx, JSValueConst self,
                             int argc, JSValueConst *argv) {
    if (driving_typed) return JS_ThrowTypeError(ctx, "session busy");
    if (session) api->close(session);
    session = NULL;
    return JS_UNDEFINED;
}

int qjs_ext_workflow_init(JSContext *ctx, JSRuntime *rt) {
    api = resolve();
    if (!compatible(api)) return -1;
    session = api->open();
    JSValue global = JS_GetGlobalObject(ctx);
    int status = JS_SetPropertyStr(ctx, global, "workflowAdvance",
        JS_NewCFunction(ctx, advance, "workflowAdvance", 1));
    status |= JS_SetPropertyStr(ctx, global, "workflowDrive",
        JS_NewCFunction(ctx, drive, "workflowDrive", 3));
    status |= JS_SetPropertyStr(ctx, global, "workflowDriveWords",
        JS_NewCFunctionMagic(ctx, drive_typed, "workflowDriveWords", 3, JS_CFUNC_generic_magic, 0));
    status |= JS_SetPropertyStr(ctx, global, "workflowDriveHandles",
        JS_NewCFunctionMagic(ctx, drive_typed, "workflowDriveHandles", 3, JS_CFUNC_generic_magic, 1));
    status |= JS_SetPropertyStr(ctx, global, "workflowArgument",
        JS_NewCFunction(ctx, argument, "workflowArgument", 1));
    status |= JS_SetPropertyStr(ctx, global, "workflowEmit",
        JS_NewCFunction(ctx, emit, "workflowEmit", 5));
    status |= JS_SetPropertyStr(ctx, global, "workflowBytes",
        JS_NewCFunction(ctx, bytes_view, "workflowBytes", 1));
    status |= JS_SetPropertyStr(ctx, global, "workflowClose",
        JS_NewCFunction(ctx, close_session, "workflowClose", 0));
    JS_FreeValue(ctx, global);
    return status < 0 ? -1 : 0;
}
