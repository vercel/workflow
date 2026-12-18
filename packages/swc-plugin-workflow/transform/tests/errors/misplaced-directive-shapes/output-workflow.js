/**__internal_workflows{"workflows":{"input.js":{"outerWorkflow":{"workflowId":"workflow//./input//outerWorkflow"}}},"steps":{"input.js":{"Service.run":{"stepId":"step//./input//Service.run"},"arrowStep":{"stepId":"step//./input//arrowStep"},"obj/arrowProp":{"stepId":"step//./input//obj/arrowProp"},"obj/method":{"stepId":"step//./input//obj/method"},"outerWorkflow/_anonymousStep0":{"stepId":"step//./input//outerWorkflow/_anonymousStep0"}}},"classes":{"input.js":{"Service":{"classId":"class//./input//Service"}}}}*/;
// A directive that is not the first statement is an error in every function
// shape, not just function declarations.
export const arrowStep = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input//arrowStep");
export const obj = {
    method: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input//obj/method"),
    arrowProp: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input//obj/arrowProp")
};
export class Service {
}
export async function outerWorkflow() {
    const nested = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input//outerWorkflow/_anonymousStep0");
    return nested();
}
outerWorkflow.workflowId = "workflow//./input//outerWorkflow";
globalThis.__private_workflows.set("workflow//./input//outerWorkflow", outerWorkflow);
Service.run = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step//./input//Service.run");
(function(__wf_cls, __wf_id) {
    var __wf_sym = Symbol.for("workflow-class-registry"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_cls);
    if (!Object.prototype.hasOwnProperty.call(__wf_cls, "classId")) Object.defineProperty(__wf_cls, "classId", {
        value: __wf_id,
        writable: false,
        enumerable: false,
        configurable: false
    });
})(Service, "class//./input//Service");
