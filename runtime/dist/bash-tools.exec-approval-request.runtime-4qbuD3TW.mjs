import{n as explainShellCommand}from"./extract-BA56SFpL.mjs";import{t as formatCommandSpans}from"./format-DpSQUA9n.mjs";
//!src/agents/bash-tools.exec-approval-request.runtime.ts
async function resolveExecApprovalCommandSpans(e){const t=await explainShellCommand(e);const n=formatCommandSpans(t);return n.length>0?n:void 0}export{resolveExecApprovalCommandSpans};