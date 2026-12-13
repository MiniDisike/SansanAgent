import{K as e,W as t,q as n}from"./shared-worker-host-sqlite-worker-request-class-BCiuSK5e.mjs";import{Hn as r,Rn as i,ei as a}from"./shared-worker-host-sqlite-worker-database-admission-relay-CH4cPt07.mjs";import{Q as o,St as s,bt as c,nt as l}from"./shared-worker-host-session-metadata-unavailable-error-B8Z3x3VH.mjs";import{C as u,S as d,a as f,b as p,c as m,f as h,g,i as _,t as v,u as y}from"./shared-worker-host-zod-Dq0-tW_N.mjs";import{n as b,r as x}from"./shared-worker-host-sql-connection-D35-ufx5.mjs";import"./shared-worker-host-node-sqlite-DkXTLZzA.mjs";import{d as ee,h as S,n as te,o as C,s as w,y as T}from"./shared-worker-host-kysely-sync-DVS7JgV5.mjs";import{C as E,S as ne,_ as D,a as re,b as O,c as k,f as A,h as j,m as M,t as N,w as P,x as F,y as I}from"./shared-worker-host-json-values-SXMkfNqn.mjs";import{i as L}from"./shared-worker-host-immutable-data-ofc7o_S8.mjs";import{r as ie}from"./shared-worker-host-transcript-events-Bqx_JnMZ.mjs";import{c as R,n as ae,o as z,r as oe,s as B}from"./shared-worker-host-session-entry-codec-BX9cVkgF.mjs";import{n as V,s as se,t as H}from"./shared-worker-host-tool-result-pairing-GKaTyByt.mjs";import{t as U}from"./shared-worker-host-zstd-codec-Bwg8OR0e.mjs";import"./shared-worker-host-transcript-payload-read-BCydLl1U.mjs";a(),b(),s(),l(),S(),w(),ne(),N(),e();const W=[`upstreamUserText`],G=L(e=>{let n=t(e.details);if(n?.openclawSyntheticMissingToolResult===!0&&Object.keys(n).length===1)return e;let r={...e};return n?.openclawSyntheticMissingToolResult===!0?r.details={[V]:!0}:delete r.details,r});function stripToolResultDetails(e){let n=!1,r=e.map(e=>{let r=t(e);if(r?.role!==`toolResult`||!(`details`in r))return e;let i=G(r);return n||=i!==e,i});return n?r:e}function projectModelContextMessages(e,n){let r=[];for(let i of stripToolResultDetails(e)){let e=t(i),a=t(e?.__openclaw);if(!a||!W.some(e=>e in a)){r.push(i);continue}let o={...a};for(let e of W)delete o[e];n?.(o),r.push({...e,__openclaw:o})}return r}function projectSessionModelContextEntry(e,{entry:t,omitCheckpoint:n,toolResultOmission:r}){let i={...e,parentId:t.parentId,...t.type===`compaction`||t.type===`reset`?{firstKeptEntryId:t.firstKeptEntryId}:{}};if(i.type!==`message`)return i;let[a]=projectModelContextMessages([i.message]),o={...i,message:a};return n&&o.message.role===`assistant`&&(o.message={...o.message},delete o.message.providerReplay),r!==void 0&&o.message.role===`toolResult`&&(o.message={...o.message,content:[{type:`text`,text:r}]}),o}e();const K=[`type`,`id`,`parentId`,`targetId`,`appendParentId`,`appendMode`],q=[...K,`timestamp`,`version`,`cwd`,`firstKeptEntryId`,`reason`,`tokensBefore`,`thinkingLevel`,`provider`,`modelId`,`fromId`,`customType`,`display`,`excludeFromContext`,`label`,`name`],J=[`role`,`provider`,`model`,`timestamp`,`excludeFromContext`,`openclawModelPlacement`,`toolCallId`,`toolUseId`,`tool_call_id`,`tool_use_id`,`callId`,`call_id`,`toolName`,`isError`,`stopReason`,`customType`,`display`];function pickNavigation(e,t){return Object.fromEntries(t.filter(t=>Object.hasOwn(e,t)).map(t=>[t,e[t]]))}function projectSessionModelContextNavigation(e){let t={...pickNavigation({...e},q),type:e.type,id:e.id,parentId:e.parentId,timestamp:e.timestamp};if(e.type===`message`){let r=e.message,i={...r},a=`content`in r&&Array.isArray(r.content)?r.content.flatMap(e=>n(e)&&[`toolCall`,`toolUse`,`functionCall`].includes(e.type)?[pickNavigation(e,[`type`,`id`,`name`])]:[]):[],o=n(i.details)?i.details:{},s=i.customType===`openclaw.system-update`&&(o.kind===`prompt-update`||o.kind===`runtime-context`)?o.kind:void 0;t.message={...pickNavigation(i,J),content:a,command:``,output:``,providerReplay:{type:n(i.providerReplay)?i.providerReplay.type:null},details:{[V]:se({isError:i.isError,details:i.details,content:i.content}),...s?{kind:s}:{}}}}else e.type===`compaction`||e.type===`branch_summary`?t.summary=``:e.type===`custom_message`?(t.content=[],e.customType===`openclaw.system-update`&&n(e.details)&&(e.details.kind===`prompt-update`||e.details.kind===`runtime-context`)&&(t.details={kind:e.details.kind})):e.type===`custom`&&e.customType===`openclaw.system-prompt`?t.data={restart:n(e.data)&&e.data.restart===!0}:e.type===`custom`&&e.customType===`openclaw.background-result-placement`&&(t.data=n(e.data)?pickNavigation(e.data,[`afterEntryId`,`resultEntryIds`]):e.data);return t}i();const Y=/* @__PURE__ */ new WeakSet;function projectModelContextJson(e,t,n=!1,r){let i=JSON.parse(e);return JSON.stringify(t?projectSessionModelContextNavigation(i):projectSessionModelContextEntry(i,{entry:i,omitCheckpoint:n,toolResultOmission:r}))}function projectDeepModelContextSql(e,t,n,r=T.lit(0),i=T.lit(null)){let a=`openclaw_deep_model_context`;return Y.has(e)||(e.function(a,{deterministic:!0,directOnly:!0},(e,t,n,r)=>{if(typeof e!=`string`)throw TypeError(`Deep transcript projection requires canonical JSON text`);return projectModelContextJson(e,t===1,n===1,typeof r==`string`?r:void 0)}),Y.add(e)),C(e).fn(a,[t,T.lit(+!!n),r,i])}function projectModelContextEventSql(e,t,n,r,i=M(e,t,T.lit(`$.message.role`)),a=F(e,t)){if(x(e)){let e=postgresModelEventSql(t,i),a=r?T`CASE WHEN ${r} IS NOT NULL AND ${i} = 'toolResult'
          THEN jsonb_set(${e}, '{message,content}', jsonb_build_array(jsonb_build_object('type', 'text', 'text', ${r}::text)))
          ELSE ${e} END`:e;return T`(CASE WHEN ${n} = 1
      THEN ${a} #- '{message,providerReplay}' ELSE ${a} END)::text`}let o=W.map(e=>`$.message.__openclaw.${e}`),s=D(e,t,o.map(e=>T.val(e))),c=T`CASE WHEN ${i} = 'toolResult'
    THEN ${D(e,s,[T.lit(`$.message.details`)])} ELSE ${s} END`,l=r?T`CASE WHEN ${r} IS NOT NULL AND ${i} = 'toolResult'
      THEN ${I(e,c,T.lit(`$.message.content`),re(e,[A(e,{type:T.lit(`text`),text:r})]),!0)} ELSE ${c} END`:c;return T`CASE WHEN NOT ${a} THEN ${projectDeepModelContextSql(e,t,!1,n,r)}
    WHEN ${n} = 1
    THEN ${D(e,l,[T.lit(`$.message.providerReplay`)])} ELSE ${l} END`}function contentPropertySql(e,t){return T`CASE WHEN typeof(key) = 'integer' AND key < 8
    THEN json_extract(${e}, fullkey || ${`.${t}`})
    ELSE json_extract(value, ${`$.${t}`}) END`}function jsonMemberValue(e){let t=T.ref(`${e}.type`),n=T.ref(`${e}.value`);return T`CASE ${t}
    WHEN 'object' THEN json(${n})
    WHEN 'array' THEN json(${n})
    WHEN 'true' THEN json('true') WHEN 'false' THEN json('false')
    ELSE ${n} END`}function projectTranscriptPayloadNavigationSql(e,t){if(x(e))return T`(
      SELECT coalesce(json_object_agg(root_member.key, CASE
        WHEN root_member.key = 'message' AND json_typeof(root_member.value) = 'object' THEN (
          SELECT coalesce(json_object_agg(message_member.key, CASE
            WHEN message_member.key = '__openclaw' AND json_typeof(message_member.value) = 'object' THEN (
              SELECT coalesce(json_object_agg(internal.key, internal.value), '{}'::json)
              FROM json_each(message_member.value) AS internal
              WHERE internal.key IN ('runId', 'steerTargetRunId', 'contextFreeCommand'))
            ELSE message_member.value END), '{}'::json)
          FROM json_each(root_member.value) AS message_member
          WHERE message_member.key IN ('role', 'idempotencyKey', 'provenance', 'excludeFromContext', '__openclaw'))
        ELSE root_member.value END), '{}'::json)::text
      FROM json_each(${t}::json) AS root_member
      WHERE root_member.key IN (${T.join([...q,`message`])}))`;let n=T.ref(`message_member.value`),r=j(e,n,[`runId`,`steerTargetRunId`,`contextFreeCommand`]),i=T`(SELECT json_group_object(message_member.key,
    CASE WHEN message_member.key = '__openclaw' AND message_member.type = 'object'
      THEN json(${r}) ELSE ${jsonMemberValue(`message_member`)} END)
    FROM json_each(root_member.value) AS message_member
    WHERE message_member.key IN ('role', 'idempotencyKey', 'provenance', 'excludeFromContext', '__openclaw'))`;return T`(SELECT json_group_object(root_member.key,
    CASE WHEN root_member.key = 'message' AND root_member.type = 'object'
      THEN json(${i}) ELSE ${jsonMemberValue(`root_member`)} END)
    FROM json_each(${t}) AS root_member
    WHERE root_member.key IN (${T.join([...q,`message`])}))`}function projectTranscriptNavigationSql(e,t){return T`CASE WHEN ${k(e,t)}
    THEN ${j(e,t,K)} ELSE ${t} END`}function projectResetBoundaryNavigationSql(e,t){let n=j(e,t,[...K,`timestamp`,`firstKeptEntryId`,`customType`,`display`]);return T`CASE WHEN ${k(e,t)} THEN
    CASE WHEN ${O(e,t)} = 'object' THEN
      ${I(e,n,T.lit(`$.message`),A(e,{role:M(e,t,T.lit(`$.message.role`))}),!0)}
    ELSE ${t} END
    ELSE ${t} END`}function systemUpdateKindSql(e,t){return T`CASE
    WHEN ${M(e,t,T.lit(`$.customType`))} = 'openclaw.system-update'
      AND ${M(e,t,T.lit(`$.details.kind`))} IN ('prompt-update', 'runtime-context')
    THEN ${M(e,t,T.lit(`$.details.kind`))} ELSE NULL END`}function projectModelContextNavigationSql(e,t,n,i=F(e,t)){if(x(e)){let r=T.ref(`nav_parts.event`),i=T.ref(`nav_parts.message`),a=T.ref(`nav_parts.content`),o=n??T`${r} ->> 'type'`,s=k(e,t);return T`CASE WHEN ${s} THEN (
      WITH nav_input AS MATERIALIZED (SELECT (CASE WHEN ${s} THEN ${t} END)::jsonb AS event),
      nav_parts AS MATERIALIZED (SELECT event, event -> 'message' AS message,
        event #> '{message,content}' AS content FROM nav_input)
      SELECT ${postgresModelNavigationSql(r,i,a,o)}::text FROM nav_parts)
      ELSE ${t} END`}let a=n??M(e,t,T.lit(`$.type`)),o=j(e,t,q),s=r()?T`jsonb_extract(${t}, '$.message')`:T`json_extract(${t}, '$.message')`,c=j(e,s,J),l=systemUpdateKindSql(e,s),u=systemUpdateKindSql(e,t),d=T`json_set(${o}, '$.content', json('[]'))`,f=T`(SELECT json_group_array(json_object(
    'type', ${contentPropertySql(t,`type`)}, 'id', ${contentPropertySql(t,`id`)},
    'name', ${contentPropertySql(t,`name`)}))
    FROM json_each(${t}, '$.message.content') WHERE type = 'object'
    AND ${contentPropertySql(t,`type`)} IN ('toolCall', 'toolUse', 'functionCall'))`,p=T`COALESCE(json_extract(${t}, ${`$.message.details.${V}`}), 0) = 1 OR EXISTS (
    SELECT 1 FROM json_each(${t}, '$.message.content') WHERE type = 'object'
    AND ${contentPropertySql(t,`type`)} = 'text' AND ${contentPropertySql(t,`text`)} = ${H})`,m=T`CASE ${a}
    WHEN 'message' THEN json_set(${o}, '$.message', json_set(${c},
      '$.content', json(${f}), '$.command', '', '$.output', '',
      '$.providerReplay', json_object('type', json_extract(${t}, '$.message.providerReplay.type')),
      '$.details', json_patch(json_object(${V}, json(CASE WHEN (${p}) THEN 'true' ELSE 'false' END)),
        CASE WHEN ${l} IS NULL THEN json('{}') ELSE json_object('kind', ${l}) END)))
    WHEN 'custom_message' THEN CASE WHEN ${u} IS NULL THEN ${d}
      ELSE json_set(${d}, '$.details', json_object('kind', ${u})) END
    WHEN 'custom' THEN CASE WHEN ${M(e,t,T.lit(`$.customType`))} = 'openclaw.system-prompt'
      THEN json_set(${o}, '$.data', json_object('restart', json(CASE
        WHEN json_type(${t}, '$.data.restart') = 'true' THEN 'true' ELSE 'false' END)))
      WHEN ${M(e,t,T.lit(`$.customType`))} = ${R}
      THEN ${I(e,o,T.lit(`$.data`),C(e).fn(`json`,[j(e,M(e,t,T.lit(`$.data`)),[`afterEntryId`,`resultEntryIds`])]),!0)}
      ELSE ${o} END
    WHEN 'compaction' THEN json_set(${o}, '$.summary', '')
    WHEN 'branch_summary' THEN json_set(${o}, '$.summary', '')
    ELSE ${o} END`;return T`CASE WHEN ${i} THEN ${m}
    ELSE ${projectDeepModelContextSql(e,t,!0)} END`}function projectPostgresModelContextRowsSql(e){let t=T.ref(`context_projected.event`),n=T.ref(`context_projected.message`),r=T.ref(`context_projected.content`),i=T`${t} ->> 'type'`,a=T`(strpos(event_json, ${`\\u`}) = 0
    OR pg_input_is_valid(event_json, 'jsonb'))`,o=postgresModelEventSql(T.ref(`context_parts.event`),T`context_parts.message ->> 'role'`);return T`(
    WITH context_input AS MATERIALIZED (
      SELECT seq, CASE WHEN navigation_json IS NULL AND ${a} THEN event_json::jsonb END AS event,
        CASE WHEN navigation_json IS NULL AND NOT ${a} THEN event_json END AS exceptional_json,
        navigation_json::jsonb AS metadata FROM (${e}) AS selected
    ), context_parts AS MATERIALIZED (
      SELECT *, event -> 'message' AS message, event #> '{message,content}' AS content FROM context_input
    ), context_projected AS MATERIALIZED (
      SELECT *, ${o} AS model FROM context_parts
    ) SELECT seq,
      CASE WHEN metadata IS NULL THEN ${postgresModelNavigationSql(t,n,r,i)}::text
        ELSE (metadata -> 'model')::text END AS navigation_json,
      CASE WHEN metadata IS NULL THEN octet_length(model::text)
        ELSE (metadata ->> 'modelBytes')::double precision END AS model_bytes,
      CASE WHEN metadata IS NULL THEN octet_length((model #- '{message,providerReplay}')::text)
        ELSE (metadata ->> 'modelWithoutCheckpointBytes')::double precision END AS retained_bytes,
      exceptional_json
    FROM context_projected ORDER BY seq
  )`}function postgresModelEventSql(e,t){let n=e;for(let e of W)n=T`(${n}::jsonb #- ${T.lit(`{message,__openclaw,${e}}`)}::text[])`;return T`CASE WHEN ${t} = 'toolResult'
    THEN ${n} #- '{message,details}' ELSE ${n} END`}function postgresNavigationObjectSql(e,t){return T`(
    SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(${e}) = 'object' THEN ${e} ELSE '{}'::jsonb END)
    WHERE key IN (${T.join(t.map(e=>T.lit(e)))})
  )`}function postgresModelNavigationSql(e,t,n,r){let i=postgresNavigationObjectSql(e,q),a=postgresNavigationObjectSql(t,J),o=T`jsonb_array_elements(
    CASE WHEN jsonb_typeof(${n}) = 'array' THEN ${n} ELSE '[]'::jsonb END)`,s=T`(
    SELECT coalesce(jsonb_agg(jsonb_build_object('type', value ->> 'type', 'id', value ->> 'id', 'name', value ->> 'name')), '[]'::jsonb)
    FROM ${o} WHERE jsonb_typeof(value) = 'object' AND value ->> 'type' IN ('toolCall', 'toolUse', 'functionCall'))`,c=T`coalesce((${t} #> ${T.lit(`{details,${V}}`)}::text[])::text, 'false') IN ('true', '1') OR EXISTS (
    SELECT 1 FROM ${o} WHERE value ->> 'type' = 'text' AND value ->> 'text' = ${H})`,l=T`CASE WHEN ${t} ->> 'customType' = 'openclaw.system-update'
    AND ${t} #>> '{details,kind}' IN ('prompt-update', 'runtime-context') THEN ${t} #>> '{details,kind}' END`,u=T`CASE WHEN ${e} ->> 'customType' = 'openclaw.system-update'
    AND ${e} #>> '{details,kind}' IN ('prompt-update', 'runtime-context') THEN ${e} #>> '{details,kind}' END`;return T`CASE ${r}
    WHEN 'message' THEN ${i} || jsonb_build_object('message', ${a} || jsonb_build_object(
      'content', ${s}, 'command', '', 'output', '',
      'providerReplay', jsonb_build_object('type', ${t} #>> '{providerReplay,type}'),
      'details', jsonb_build_object(${T.lit(V)}, (${c})) ||
        CASE WHEN ${l} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('kind', ${l}) END))
    WHEN 'custom_message' THEN ${i} || jsonb_build_object('content', '[]'::jsonb) ||
      CASE WHEN ${u} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('details', jsonb_build_object('kind', ${u})) END
    WHEN 'custom' THEN CASE WHEN ${e} ->> 'customType' = 'openclaw.system-prompt'
      THEN ${i} || jsonb_build_object('data', jsonb_build_object('restart', coalesce((${e} #> '{data,restart}')::text, 'false') = 'true'))
      WHEN ${e} ->> 'customType' = ${R}
      THEN ${i} || jsonb_build_object('data', ${postgresNavigationObjectSql(T`${e} -> 'data'`,[`afterEntryId`,`resultEntryIds`])})
      ELSE ${i} END
    WHEN 'compaction' THEN ${i} || jsonb_build_object('summary', '')
    WHEN 'branch_summary' THEN ${i} || jsonb_build_object('summary', '')
    ELSE ${i} END`}e(),v();const X={id:p().min(1),parentId:d([p(),f()]).optional(),timestamp:p().optional(),appendMode:u().optional()},ce=g({kind:h(`canonical`),hasParentId:m(),entry:y(`type`,[g({...X,type:h(`message`),assistantResponseId:p().optional(),assistantRunId:p().optional()}),g({...X,type:h(`custom_message`),customType:p().min(1)}),g({...X,type:h(`label`),targetId:p().min(1),label:p().optional()}),g({...X,type:_([`thinking_level_change`,`model_change`,`compaction`,`reset`,`branch_summary`,`custom`,`session_info`])})])}).refine(({entry:e,hasParentId:t})=>t===(e.parentId!==void 0));function projectSessionTranscriptReportFacts(e){let{entry:t,recognized:n}=ae(e,3);if(!n||t.type===`session`){let t=z(e);if(t)return{kind:`leaf`,entry:t};let n=B(e);return n?{kind:`link`,...n}:{kind:`ignored`}}let r={id:t.id,parentId:t.parentId,timestamp:t.timestamp,appendMode:t.appendMode},i=Object.hasOwn(t,`parentId`);return t.type===`label`?{kind:`canonical`,hasParentId:i,entry:{...r,type:t.type,targetId:t.targetId,label:t.label}}:t.type===`custom_message`?{kind:`canonical`,hasParentId:i,entry:{...r,type:t.type,customType:t.customType}}:t.type===`message`?{kind:`canonical`,hasParentId:i,entry:{...r,type:t.type,...t.message.role===`assistant`?{assistantRunId:ie(t.message),...typeof t.message.responseId==`string`?{assistantResponseId:t.message.responseId}:{}}:{}}}:{kind:`canonical`,hasParentId:i,entry:{...r,type:t.type}}}function decodeSessionTranscriptReportFacts(e){if(n(e))switch(e.kind){case`canonical`:{let t=ce.safeParse(e);return t.success?t.data:void 0}case`leaf`:{if(!n(e.entry))return;let t=z({...e.entry,type:`leaf`});return t?{kind:`leaf`,entry:t}:void 0}case`link`:{let t=B(e);return t?{kind:`link`,...t}:void 0}case`ignored`:return{kind:`ignored`};default:return}}S(),N(),w(),i(),b();const Z={version:1,report:null,navigation:{},reset:{},model:{},modelBytes:0,modelWithoutCheckpointBytes:0,withoutCustomDataBytes:0};function minimumNavigationBytes(e){return Buffer.byteLength(JSON.stringify({...Z,navigation:e,reset:e,model:e}))-4}const le=[minimumNavigationBytes({}),minimumNavigationBytes({type:0,id:0}),minimumNavigationBytes({type:0,id:0,parentId:0})];function navigationProjection(e,t,n,r){if(x(e))return T`CASE
      WHEN ${F(e,r)} AND ${F(e,n)} THEN CASE
      WHEN json_typeof(${r}::json) != 'object'
        OR coalesce(json_typeof(${r}::json -> 'message'), 'null') NOT IN ('object', 'null') THEN NULL
      ELSE json_build_object('version', 1,
        'report', ${n}::json,
        'navigation', ${projectTranscriptPayloadNavigationSql(e,t)}::json,
        'reset', ${projectResetBoundaryNavigationSql(e,r)}::json,
        'model', ${projectModelContextNavigationSql(e,t)}::json,
        'modelBytes', octet_length(${projectModelContextEventSql(e,t,T.lit(0))}),
        'modelWithoutCheckpointBytes', octet_length(${projectModelContextEventSql(e,t,T.lit(1))}),
        'withoutCustomDataBytes', octet_length(${D(e,t,[T.lit(`$.data`)])}))::text
      END ELSE NULL END`;let i=A(e,{...Object.fromEntries(Object.entries(Z).map(([e,t])=>[e,typeof t==`number`?T.lit(t):T`json(${JSON.stringify(t)})`])),report:T`json(${n})`,navigation:T`json(${projectTranscriptPayloadNavigationSql(e,t)})`,reset:T`json(${projectResetBoundaryNavigationSql(e,r)})`,model:T`json(${projectModelContextNavigationSql(e,t,void 0,T.lit(1))})`,modelBytes:T`octet_length(${projectModelContextEventSql(e,t,T.lit(0),void 0,void 0,T.lit(1))})`,modelWithoutCheckpointBytes:T`octet_length(${projectModelContextEventSql(e,t,T.lit(1),void 0,void 0,T.lit(1))})`,withoutCustomDataBytes:T`octet_length(json_remove(${t}, '$.data'))`});return T`CASE WHEN json_valid(${r}) AND json_valid(${n}) THEN CASE
    WHEN json_type(${t}) != 'object'
      OR coalesce(json_type(${t}, '$.message'), 'null') NOT IN ('object', 'null') THEN NULL
    ELSE ${i} END ELSE NULL END`}const ue=te(e=>ee(e,t=>{let n=C(e),i=n.selectFrom(n.selectNoFrom([t(e=>e.eventJson).as(`event_json`),t(e=>e.reportJson).as(`report_json`)]).as(`input`)).select([`input.event_json`,`input.report_json`]).select(t=>!x(e)&&r()?T`CASE WHEN json_valid(${t.ref(`input.event_json`)})
                  THEN jsonb(${t.ref(`input.event_json`)}) ELSE ${t.ref(`input.event_json`)} END`.as(`event_projection`):t.ref(`input.event_json`).as(`event_projection`));return n.with(e=>e(`source`).notMaterialized(),()=>i).with(e=>e(`metadata`).materialized(),t=>t.selectFrom(`source`).select(t=>navigationProjection(e,t.ref(`source.event_projection`),t.ref(`source.report_json`),t.ref(`source.event_json`)).as(`navigation_json`))).selectFrom(`metadata`).select(t=>T`CASE WHEN ${F(e,t.ref(`metadata.navigation_json`))}
                AND octet_length(metadata.navigation_json) <= ${16384}
                THEN metadata.navigation_json ELSE NULL END`.as(`navigation_json`))}));function readTranscriptPayloadNavigation(e,t,n){return ue(e)({eventJson:t,reportJson:n})?.navigation_json??null}const Q=/* @__PURE__ */ new Set([`session`,`message`,`reset`,`compaction`,`custom_message`,`custom`]),$=/* @__PURE__ */ new Set([`openclaw.runtime-context`,`openclaw.cache-ttl`]),de=/* @__PURE__ */ new Set([`user`,`assistant`,`toolResult`,`system`]);function discriminator(e,t){let n=E(e);return typeof n==`string`&&t.has(n)?n:null}function deriveTranscriptPredicateFields(e){let t=P(e,[`type`,`customType`,`display`,`message`]);if(!t.valid||t.maximumDepth>1e3)return{navigation_type:null,navigation_custom_type:null,navigation_display:0,message_role:null,navigation_last_type:null,navigation_last_custom_type:null,navigation_valid:0};let n=t.first.get(`message`),r=n?.kind===`object`?P(n.text,[`role`]).first.get(`role`):void 0;return{navigation_type:discriminator(t.first.get(`type`),Q),navigation_custom_type:discriminator(t.first.get(`customType`),$),navigation_display:+(E(t.first.get(`display`))===!0),message_role:discriminator(r,de),navigation_last_type:discriminator(t.last.get(`type`),Q),navigation_last_custom_type:discriminator(t.last.get(`customType`),$),navigation_valid:1}}function assertTranscriptNavigationValid(e){if(e===0)throw Error(`malformed JSON in transcript navigation; run openclaw doctor to inspect the agent database`)}S(),N(),w(),b();function readTranscriptStorageEncoding(e){if(x(e))return`UTF-8`;let t=o(e);if(!t)throw Error(`Transcript payload preparation requires admitted SQLite schema facts`);return t.textEncoding}const identityPayload=(e,t)=>({...deriveTranscriptPredicateFields(e),event_json:e,event_zstd:null,event_utf8_bytes:t,navigation_json:null});function prepareTranscriptPayload(e,t,n,r=readTranscriptStorageEncoding(e),i){let a=Buffer.byteLength(t,`utf8`),o=r===`UTF-8`,s=identityPayload(t,o?a:null);if(x(e)||!o||a>4194304||t.includes(`\\u`)||t.includes(`\0`))return s;let c=U();if(a<1024||!t.isWellFormed())return s;let l=Buffer.from(t,`utf8`),u=c.compress(l,1,!0),d=a-Math.max(64,Math.ceil(a/10));if(u.byteLength>d)return s;if(i!==void 0)return u.byteLength+Buffer.byteLength(i,`utf8`)<=d?{...s,event_json:null,event_zstd:u,navigation_json:i}:s;let f;try{let e=n===void 0?JSON.parse(t):n;if(oe([e]))return s;let r=projectSessionTranscriptReportFacts(e);f=JSON.stringify(r);let i=le[r.kind===`canonical`?r.entry.parentId===void 0?1:2:0];if(u.byteLength+Buffer.byteLength(f,`utf8`)+i>d)return s}catch{return s}let p=readTranscriptPayloadNavigation(e,t,f);return p===null||u.byteLength+Buffer.byteLength(p,`utf8`)>d?s:{...s,event_json:null,event_zstd:u,navigation_json:p}}function transcriptEventNavigationSql(e,t=`transcript_events`){return storedProjectionSql(e,`navigation`,T.ref(`${t}.event_json`),t)}function transcriptPredicateSql(e,t,n=`transcript_events`){let r=T.ref(`${n}.${t}`);if(x(e))return r;let i=T.ref(`${n}.navigation_type`),a=T.ref(`${n}.navigation_valid`),o=T.ref(`${n}.event_json`),s=T.ref(`${n}.navigation_json`),c=T`coalesce(${o}, ${M(e,s,T.lit(`$.navigation`),`json`)})`,l=F(e,c),u=T`CASE WHEN ${l} THEN ${c} ELSE '{}' END`,d;if(t===`navigation_valid`)d=T`coalesce(${l}, 0)`;else if(t===`navigation_display`)d=T`CASE WHEN json_type(${u}, '$.display') = 'true' THEN 1 ELSE 0 END`;else{let n=t===`navigation_custom_type`||t===`navigation_last_custom_type`,r=t===`message_role`?`$.message.role`:n?`$.customType`:`$.type`,i=t===`navigation_last_type`||t===`navigation_last_custom_type`?T`(SELECT value FROM json_each(${u}) WHERE key = ${T.lit(n?`customType`:`type`)} ORDER BY id DESC LIMIT 1)`:M(e,u,T.lit(r)),a=t===`message_role`?[`user`,`assistant`,`toolResult`,`system`]:n?[`openclaw.runtime-context`,`openclaw.cache-ttl`]:[`session`,`message`,`reset`,`compaction`,`custom_message`,`custom`];d=T`CASE WHEN ${i} IN (${T.join(a.map(e=>T.lit(e)))}) THEN ${i} END`}return T`CASE WHEN ${i} IS NOT NULL OR ${a} = 0
    THEN ${r} ELSE ${d} END`}function transcriptEventRunIdSql(e,t=`transcript_events`){let n=transcriptEventNavigationSql(e,t);return T`CASE WHEN ${k(e,n)}
    THEN ${M(e,n,T.lit(`$.message.__openclaw.runId`))} END`}function storedProjectionSql(e,t,n,r){let i=T.ref(`${r}.navigation_json`);return T`CASE WHEN ${i} IS NULL THEN ${n}
    ELSE ${M(e,i,T.val(`$.${t}`),`json`)} END`}function transcriptEventResetNavigationSql(e,t=`transcript_events`){return storedProjectionSql(e,`reset`,projectResetBoundaryNavigationSql(e,T.ref(`${t}.event_json`)),t)}function transcriptEventModelNavigationSql(e,t=`transcript_events`,n){return storedProjectionSql(e,`model`,projectModelContextNavigationSql(e,T.ref(`${t}.event_json`),n),t)}function transcriptEventDependencyNavigationSql(e,t,n=`event`){let r=transcriptPredicateSql(e,`navigation_type`,n),i=transcriptPredicateSql(e,`message_role`,n);return T`CASE
    WHEN ${r} IN ('custom', 'reset') OR ${r} IS NULL
      OR (${r} = 'message' AND ${t} = 0 AND ${i} = 'assistant')
    THEN ${transcriptEventModelNavigationSql(e,n)}
    ELSE '{}' END`}function transcriptEventModelBytesSql(e){let t=T.ref(`transcript_events.navigation_json`),n=T.ref(`transcript_events.event_json`);return T`CASE WHEN ${t} IS NULL
    THEN octet_length(${projectModelContextEventSql(e,n,T.lit(0))})
    ELSE ${M(e,t,T.lit(`$.modelBytes`),`number`)} END`}function transcriptEventRetainedModelBytesSql(e){let t=T.ref(`transcript_events.event_json`),n=T.ref(`transcript_events.navigation_json`),r=O(e,t,T.lit(`$.message.providerReplay`));return T`CASE
    WHEN ${n} IS NOT NULL
      THEN ${M(e,n,T.lit(`$.modelWithoutCheckpointBytes`),`number`)}
    WHEN CASE WHEN ${F(e,t)} THEN ${r} IS NOT NULL ELSE 1 END
      THEN octet_length(${projectModelContextEventSql(e,t,T.lit(1))}) END`}function transcriptEventWithoutCustomDataBytesSql(e,t=`transcript_events`){let n=T.ref(`${t}.navigation_json`),r=T.ref(`${t}.event_json`);return T`CASE WHEN ${n} IS NULL
    THEN octet_length(${D(e,r,[T.lit(`$.data`)])})
    ELSE ${M(e,n,T.lit(`$.withoutCustomDataBytes`),`number`)} END`}function transcriptEventUtf8BytesSql(e=`transcript_events`){return T.ref(`${e}.event_utf8_bytes`)}function isHistoricalTranscriptActiveFactsSchema(e){if(x(e)){let t=c(e);return t!==void 0&&t.version<41&&!t.catalog.some(e=>e.table===`session_transcript_active_event_facts`)}let t=o(e);return t!==void 0&&t.userVersion<41&&!t.tables.has(`session_transcript_active_event_facts`)}export{projectModelContextMessages as C,projectSessionModelContextEntry as S,projectModelContextEventSql as _,transcriptEventModelBytesSql as a,projectTranscriptNavigationSql as b,transcriptEventResetNavigationSql as c,transcriptEventUtf8BytesSql as d,transcriptEventWithoutCustomDataBytesSql as f,projectSessionTranscriptReportFacts as g,decodeSessionTranscriptReportFacts as h,transcriptEventDependencyNavigationSql as i,transcriptEventRetainedModelBytesSql as l,assertTranscriptNavigationValid as m,prepareTranscriptPayload as n,transcriptEventModelNavigationSql as o,transcriptPredicateSql as p,readTranscriptStorageEncoding as r,transcriptEventNavigationSql as s,isHistoricalTranscriptActiveFactsSchema as t,transcriptEventRunIdSql as u,projectModelContextJson as v,stripToolResultDetails as w,projectSessionModelContextNavigation as x,projectPostgresModelContextRowsSql as y};