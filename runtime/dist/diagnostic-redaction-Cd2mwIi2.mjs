import{a as redactSecrets}from"./redact-Xwewcipj.mjs";import{t as sanitizeDiagnosticPayload}from"./payload-redaction-DgImH2i8.mjs";
//!src/agents/diagnostic-redaction.ts
function redactAgentDiagnosticPayload(e){return redactSecrets(sanitizeDiagnosticPayload(e))}export{redactAgentDiagnosticPayload as t};