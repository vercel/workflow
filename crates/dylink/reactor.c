// A second consumer: a plain C WASI reactor, without a JavaScript VM.
#include "api.h"
#include <stdlib.h>

static const WorkflowApi *api;
static WorkflowSession *session;
static uint8_t *result;
static size_t result_len;

int bind_workflow(const WorkflowApi *provider) {
    if (session || !compatible(provider)) return -1;
    api = provider;
    session = api->open();
    return 0;
}

size_t deliver(const uint8_t *input, size_t input_len) {
    free(result);
    result = api->advance(session, input, input_len, &result_len);
    return result_len;
}

// An actual typed consumer with no QuickJS, payload codec or class registry.
// This fixture forwards a hook to a step, then returns the step result.
// The provider resolves the borrowed ID before the activation scope expires.
static int forward(void *user, uint32_t first, double now, const Resolution *jobs,
                   size_t count, ReplySink *sink, PayloadScope *scope) {
    if (first == 0 && !count)
        return api->emit(sink, 3, "document", 8, 0, 0, 0);
    if (count != 1 || !jobs[0].present) return -1;
    if (first == 1 && jobs[0].id == 0)
        return api->emit(sink, 1, "store", 5, jobs[0].value, 0, 0);
    if (first == 2 && jobs[0].id == 1)
        return api->emit(sink, 0, "", 0, jobs[0].value, 0, 0);
    return -1;
}

size_t forward_delivery(const uint8_t *input, size_t input_len) {
    free(result);
    result = api->drive_handles(session, input, input_len, &result_len, NULL, forward);
    return result ? result_len : 0;
}

const uint8_t *output(void) {
    return result;
}

void close_workflow(void) {
    free(result);
    result = NULL;
    if (session) api->close(session);
    session = NULL;
}
