/**__internal_workflows{"workflows":{"input.js":{"outerWorkflow":{"workflowId":"workflow//./input//outerWorkflow"}}},"steps":{"input.js":{"Service.run":{"stepId":"step//./input//Service.run"},"arrowStep":{"stepId":"step//./input//arrowStep"},"obj/arrowProp":{"stepId":"step//./input//obj/arrowProp"},"obj/method":{"stepId":"step//./input//obj/method"},"outerWorkflow/_anonymousStep0":{"stepId":"step//./input//outerWorkflow/_anonymousStep0"},"outerWorkflow/nested":{"stepId":"step//./input//outerWorkflow/nested"}}},"classes":{"input.js":{"Service":{"classId":"class//./input//Service"}}}}*/;
var outerWorkflow$nested = async ()=>{
    const value = 1;
    // Error: directive must be at the top of the function
    'use step';
    return value;
};
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "outerWorkflow$nested",
        configurable: true
    });
})(outerWorkflow$nested, "step//./input//outerWorkflow/nested");
var outerWorkflow$_anonymousStep0 = async ()=>{
    const value = 1;
    'use step';
    return value;
};
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "outerWorkflow$_anonymousStep0",
        configurable: true
    });
})(outerWorkflow$_anonymousStep0, "step//./input//outerWorkflow/_anonymousStep0");
var obj$method = async function() {
    await Promise.resolve();
    // Error: directive must be at the top of the function
    'use step';
};
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "obj$method",
        configurable: true
    });
})(obj$method, "step//./input//obj/method");
var obj$arrowProp = async function() {
    const y = 1;
    // Error: directive must be at the top of the function
    'use step';
    return y;
};
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "obj$arrowProp",
        configurable: true
    });
})(obj$arrowProp, "step//./input//obj/arrowProp");
// A directive that is not the first statement is an error in every function
// shape, not just function declarations.
export const arrowStep = async ()=>{
    const x = 42;
    // Error: directive must be at the top of the function
    'use step';
    return x;
};
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "arrowStep",
        configurable: true
    });
})(arrowStep, "step//./input//arrowStep");
export const obj = {
    method: obj$method,
    arrowProp: obj$arrowProp
};
export class Service {
    static async run() {
        const z = 1;
        // Error: directive must be at the top of the function
        'use step';
        return z;
    }
}
export async function outerWorkflow() {
    throw new Error("You attempted to execute workflow outerWorkflow function directly. To start a workflow, use start(outerWorkflow) from workflow/api");
}
outerWorkflow.workflowId = "workflow//./input//outerWorkflow";
(function(__wf_fn, __wf_id) {
    var __wf_sym = Symbol.for("@workflow/core//registeredSteps"), __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    __wf_reg.set(__wf_id, __wf_fn);
    __wf_fn.stepId = __wf_id;
    Object.defineProperty(__wf_fn, "name", {
        value: "run",
        configurable: true
    });
})(Service.run, "step//./input//Service.run");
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
