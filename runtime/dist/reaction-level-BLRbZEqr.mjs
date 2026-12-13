import{g as resolveReactionLevel}from"./status-helpers-Cn-_PJtT.mjs";import{r as inspectTelegramAccount}from"./account-inspect-CqGeTypF.mjs";
//!extensions/telegram/src/reaction-level.ts
function resolveTelegramReactionLevel(e){return resolveReactionLevel({value:inspectTelegramAccount(e).config.reactionLevel,defaultLevel:`minimal`,invalidFallback:`ack`})}export{resolveTelegramReactionLevel as t};