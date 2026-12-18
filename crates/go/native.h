#pragma once
#include "../dylink/api.h"
#include <stdbool.h>

typedef struct Session Session;
typedef struct { const unsigned char *data; size_t len; } Frame;
Session *workflow_new(void);
Frame workflow_advance(Session *, const unsigned char *, size_t);
void workflow_free(Session *);
Frame workflow_drive(Session *, const uint8_t *, size_t, void *, ActivateHandles);
int workflow_inspect(PayloadScope *, int32_t, ValueView *);
int workflow_push(PayloadScope *, const ValueView *);
int32_t workflow_seal(PayloadScope *);
int workflow_emit(ReplySink *, uint32_t, const char *, size_t, int32_t, uint32_t, double);
typedef struct {
    uint32_t first;
    uint64_t now;
    size_t count;
    const Resolution *jobs;
    size_t view_count;
    const ValueView *views;
    ReplySink *sink;
    PayloadScope *builder;
} Batch;
Frame workflow_pull(Session *, const uint8_t *, size_t, bool, Batch *);
