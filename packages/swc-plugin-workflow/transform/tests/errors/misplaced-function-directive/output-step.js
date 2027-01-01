/**__internal_workflows{"workflows":{"input.js":{"badWorkflow":{"workflowId":"workflow//./input//badWorkflow"}}},"steps":{"input.js":{"badStep":{"stepId":"step//./input//badStep"}}}}*/;
export async function badStep() {
    const x = 42;
    // Error: directive must be at the top of function
    'use step';
    return x;
}
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "badStep",
        configurable: true
    });
})(badStep, "step//./input//badStep");
export const badWorkflow = async ()=>{
    throw new Error("You attempted to execute workflow badWorkflow function directly. To start a workflow, use start(badWorkflow) from workflow/api");
};
badWorkflow.workflowId = "workflow//./input//badWorkflow";
