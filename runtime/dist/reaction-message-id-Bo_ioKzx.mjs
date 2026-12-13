import{u as readStringOrNumberParam}from"./common-CWH-RK4q.mjs";
//!src/channels/plugins/actions/reaction-message-id.ts
function resolveReactionMessageId(e){return readStringOrNumberParam(e.args,`messageId`)??e.toolContext?.currentMessageId}export{resolveReactionMessageId as t};