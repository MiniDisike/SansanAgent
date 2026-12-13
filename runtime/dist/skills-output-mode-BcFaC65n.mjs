import{a as resolveCliParentCommandPath}from"./config-output-mode-DyUh8nr9.mjs";import{C as hasMachineOutputOption}from"./argv-Dzqy3k6v.mjs";
//!src/cli/skills-output-mode.ts
function isSkillsMachineOutput(e,t){return resolveCliParentCommandPath(e,`skills`)?.[1]===`verify`&&!hasMachineOutputOption(e,`--card`,t)}export{isSkillsMachineOutput as t};