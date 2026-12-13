import{AsyncLocalStorage}from"node:async_hooks";
//!packages/memory-host-sdk/src/host/read-source.ts
const observedRead=new AsyncLocalStorage;function currentMemoryReadObserver(){return observedRead.getStore()}async function captureMemoryReadSource(e){let t;return{result:await observedRead.run(e=>{t=e},e),source:t}}export{currentMemoryReadObserver as n,captureMemoryReadSource as t};