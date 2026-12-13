import{s as measureDiagnosticsTimelineSpan}from"./diagnostics-timeline-B1CBPFVG.mjs";
//!src/agents/startup-timing.ts
function measureAgentStartup(e,t,n={}){return measureDiagnosticsTimelineSpan(`agent.startup`,t,{config:n.config,phase:`agent.startup`,attributes:{stage:e}})}export{measureAgentStartup as t};