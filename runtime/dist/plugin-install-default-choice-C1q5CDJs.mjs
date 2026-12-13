//!src/infra/clawhub-spec.ts
function parseClawHubPluginSpec(e){const t=e.trim();if(!t.toLowerCase().startsWith(`clawhub:`))return null;const n=t.slice(8).trim();if(!n)return null;const r=n.lastIndexOf(`@`);if(r<=0)return{name:n};if(r>=n.length-1)return null;const i=n.slice(0,r).trim();const a=n.slice(r+1).trim();if(!i||!a)return null;return{name:i,version:a}}
//!src/plugins/plugin-install-default-choice.ts
function normalizePluginInstallDefaultChoice(e){return e===`clawhub`||e===`npm`||e===`local`?e:void 0}export{parseClawHubPluginSpec as n,normalizePluginInstallDefaultChoice as t};