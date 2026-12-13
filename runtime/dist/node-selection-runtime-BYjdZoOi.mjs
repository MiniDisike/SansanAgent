import{r as createLazyRuntimeModule}from"./lazy-runtime-Ds6M7vp4.mjs";import"./node-resolve-DweqFpF5.mjs";
//!src/plugin-sdk/node-selection-runtime.ts
const loadNodeExecRuntime=createLazyRuntimeModule(()=>import(`./node-exec-availability-A2PWSw5B.mjs`));async function loadNodeExecAvailability(e){return(await loadNodeExecRuntime()).loadNodeExecAvailability(e)}export{loadNodeExecAvailability as t};