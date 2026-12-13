import{n as normalizeAgentId}from"./agent-id-Cby_zQq2.mjs";import"./session-key-DzmNIMKW.mjs";
//!src/gateway/hooks-policy.ts
function resolveAllowedAgentIds(e){if(!Array.isArray(e))return;const t=/* @__PURE__ */ new Set;for(const n of e){const e=n.trim();if(!e)continue;if(e===`*`)return;t.add(normalizeAgentId(e))}return t}export{resolveAllowedAgentIds as t};