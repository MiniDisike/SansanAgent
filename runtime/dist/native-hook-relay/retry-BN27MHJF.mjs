import{a as isStateDatabaseAdmissionClosedError}from"./sqlite-error-diagnostics-CoTY4edu.mjs";import{c as toRetryError,r as createRetryRunner}from"./src-CY_qXgOR.mjs";import"./redact-BexiO9G_.mjs";import{randomBytes,randomUUID}from"node:crypto";
//!src/infra/retry-attempt-errors.ts
const retryAttemptErrors=/* @__PURE__ */ new WeakMap;function recordRetryAttemptErrors(e,t){retryAttemptErrors.set(e,[...t])}function getRetryAttemptErrors(e){return e!==null&&(typeof e===`object`||typeof e===`function`)?retryAttemptErrors.get(e):void 0}
//!src/infra/secure-random.ts
function generateSecureFraction(){return randomBytes(4).readUInt32BE(0)/4294967296}
//!src/infra/retry.ts
function createRetryFailure(e){const t=e.flatMap(e=>getRetryAttemptErrors(e)??[e]);const n=toRetryError(t.at(-1)??/* @__PURE__ */ new Error(`Retry failed`),`Non-Error thrown`);if(t.length>1)recordRetryAttemptErrors(n,t);return n}const retryAsync=createRetryRunner({shouldRetry:e=>!isStateDatabaseAdmissionClosedError(e),random:generateSecureFraction,createFailure:createRetryFailure});export{retryAsync as t};