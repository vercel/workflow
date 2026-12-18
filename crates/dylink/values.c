// VM-local conversion at the user-code boundary. This adapter has no notion
// of an SDK format, class registry, retry policy or durable event log.
#include "api.h"
#include "quickjs.h"

// Includes the metadata objects around nested application extensions.
#define MAX_TREE_DEPTH 129

static JSValue read_node(JSContext *ctx, const WorkflowApi *api,
                         PayloadScope *scope, int32_t id, unsigned depth) {
    ValueView node;
    if (depth > MAX_TREE_DEPTH || api->inspect(scope, id, &node))
        return JS_ThrowTypeError(ctx, "invalid payload reference");
    switch (node.kind) {
    case V_NULL: return JS_NULL;
    case V_BOOL: return JS_NewBool(ctx, node.number != 0);
    case V_NUMBER: return JS_NewNumber(ctx, node.number);
    case V_TEXT: return JS_NewStringLen(ctx, (const char *)node.data, node.len);
    case V_BYTES:
        // A workflow can mutate this buffer and retain it across awaits.
        // Never let it alias immutable replay history or a pending attempt.
        return JS_NewUint8ArrayCopy(ctx, node.data, node.len);
    case V_ARRAY:
    case V_OBJECT:
        break;
    default:
        return JS_ThrowTypeError(ctx, "unknown payload kind");
    }

    bool array = node.kind == V_ARRAY;
    JSValue result = array ? JS_NewArray(ctx) : JS_NewObject(ctx);
    if (JS_IsException(result)) return result;
    int32_t child = node.first;
    for (uint32_t i = 0; i < node.len; ++i) {
        JSAtom key = JS_ATOM_NULL;
        if (!array) {
            ValueView name;
            if (api->inspect(scope, child++, &name) || name.kind != V_TEXT) {
                JS_ThrowTypeError(ctx, "invalid payload key");
                goto fail;
            }
            key = JS_NewAtomLen(ctx, (const char *)name.data, name.len);
            if (key == JS_ATOM_NULL) goto fail;
        }
        JSValue value = read_node(ctx, api, scope, child++, depth + 1);
        int status = -1;
        if (!JS_IsException(value)) {
            // Define an own property without invoking inherited setters.
            status = array
                ? JS_DefinePropertyValueUint32(ctx, result, i, value, JS_PROP_C_W_E)
                : JS_DefinePropertyValue(ctx, result, key, value, JS_PROP_C_W_E);
        }
        if (!array) JS_FreeAtom(ctx, key);
        if (status < 0) goto fail;
    }
    return result;
fail:
    JS_FreeValue(ctx, result);
    return JS_EXCEPTION;
}

JSValue read_payload(JSContext *ctx, const WorkflowApi *api,
                     PayloadScope *scope, int32_t id) {
    return read_node(ctx, api, scope, id, 0);
}

static int push(JSContext *ctx, const WorkflowApi *api, PayloadScope *scope,
                ValueView view) {
    if (!api->push(scope, &view)) return 0;
    JS_ThrowTypeError(ctx, "invalid payload node or size");
    return -1;
}

static int text(JSContext *ctx, const WorkflowApi *api, PayloadScope *scope,
                const char *data, size_t len) {
    if (!data) return -1;
    int status = push(ctx, api, scope, (ValueView){
        .kind = V_TEXT, .len = len, .data = (const uint8_t *)data,
    });
    JS_FreeCString(ctx, data);
    return status;
}

// All inputs here are call-site snapshots produced by the guest's reducer.
// No application callbacks run while a Rust span or a JS buffer is borrowed.
static int write_node(JSContext *ctx, const WorkflowApi *api, PayloadScope *scope,
                      JSValueConst value, unsigned depth) {
    if (depth > MAX_TREE_DEPTH) {
        JS_ThrowRangeError(ctx, "payload nested too deeply");
        return -1;
    }
    ValueView node = {0};
    if (JS_IsNull(value)) {
        node.kind = V_NULL;
    } else if (JS_IsBool(value)) {
        node.kind = V_BOOL;
        node.number = JS_ToBool(ctx, value);
    } else if (JS_IsNumber(value)) {
        node.kind = V_NUMBER;
        if (JS_ToFloat64(ctx, &node.number, value)) return -1;
    } else if (JS_IsString(value)) {
        size_t len = 0;
        const char *data = JS_ToCStringLen(ctx, &len, value);
        return text(ctx, api, scope, data, len);
    } else if (JS_GetTypedArrayType(value) >= 0) {
        size_t len;
        node.kind = V_BYTES;
        node.data = JS_GetUint8Array(ctx, &len, value);
        if (!node.data) return -1;
        node.len = len;
    } else if (JS_IsArray(value)) {
        int64_t len;
        if (JS_GetLength(ctx, value, &len) < 0) return -1;
        node.kind = V_ARRAY;
        node.len = (uint32_t)len;
        for (uint32_t i = 0; i < node.len; ++i) {
            JSValue item = JS_GetPropertyUint32(ctx, value, i);
            if (JS_IsException(item)) return -1;
            int status = write_node(ctx, api, scope, item, depth + 1);
            JS_FreeValue(ctx, item);
            if (status) return -1;
        }
    } else if (JS_IsObject(value)) {
        JSPropertyEnum *keys;
        uint32_t count;
        node.kind = V_OBJECT;
        if (JS_GetOwnPropertyNames(ctx, &keys, &count, value,
                                   JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
            return -1;
        node.len = count;
        int status = 0;
        for (uint32_t i = 0; i < node.len; ++i) {
            size_t len = 0;
            const char *key = JS_AtomToCStringLen(ctx, &len, keys[i].atom);
            status = text(ctx, api, scope, key, len);
            if (status) break;
            JSValue item = JS_GetProperty(ctx, value, keys[i].atom);
            if (JS_IsException(item)) {
                status = -1;
                break;
            }
            status = write_node(ctx, api, scope, item, depth + 1);
            JS_FreeValue(ctx, item);
            if (status) break;
        }
        JS_FreePropertyEnum(ctx, keys, node.len);
        if (status) return -1;
    } else {
        JS_ThrowTypeError(ctx, "expected a reduced payload");
        return -1;
    }
    return push(ctx, api, scope, node);
}

int32_t write_payload(JSContext *ctx, const WorkflowApi *api,
                      PayloadScope *scope, JSValueConst value) {
    if (write_node(ctx, api, scope, value, 0)) return 0;
    int32_t id = api->seal(scope);
    if (!id) JS_ThrowTypeError(ctx, "invalid reduced payload");
    return id;
}
