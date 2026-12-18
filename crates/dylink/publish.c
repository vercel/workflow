// Startup only. quickjs-wasi 3.10 resolves env functions against its main
// module, not earlier DLLs. Its per-extension WASI factory is the available
// custom import hook. This import is private to the experiment, not a WASI API.
#include "api.h"

extern const WorkflowApi *workflow_api_v1(void);
__attribute__((import_module("wasi_snapshot_preview1"),
               import_name("workflow_publish_v1")))
extern int publish(const WorkflowApi *);

int workflow_provider_init(void) {
    return publish(workflow_api_v1());
}
