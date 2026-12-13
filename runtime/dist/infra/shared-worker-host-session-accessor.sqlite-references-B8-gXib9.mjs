import{Sr as e,kr as t}from"./shared-worker-host-openclaw-root-OJ8SWIJ9.mjs";import{n,r}from"./shared-worker-host-sql-connection-D35-ufx5.mjs";import{c as i,h as a,p as o,s,y as c}from"./shared-worker-host-kysely-sync-DVS7JgV5.mjs";import{t as l}from"./shared-worker-host-session-accessor.sqlite-scope-helpers-DkghWxCf.mjs";import{t as u}from"./shared-worker-host-session-accessor.sqlite-status-Cng-drno.mjs";import{i as d}from"./shared-worker-host-store-maintenance-DK4kiGg9.mjs";import{t as f}from"./shared-worker-host-legacy-compaction-history-DP78cilp.mjs";import{toUSVString as p}from"node:util";n(),e(),s(),a();function sessionReferenceProjection(e){return c`CASE WHEN has_optional_references = 0
      AND current_session_id NOT GLOB '*[^A-Za-z0-9._:@-]*'
      AND length(CAST(current_session_id AS BLOB)) = length(CAST(printf('%s', current_session_id) AS BLOB))
      THEN '{}'
    WHEN json_valid(entry_json) THEN CASE WHEN (SELECT encoding FROM pragma_encoding) = 'UTF-8'
      AND length(CAST(entry_json AS BLOB)) = length(CAST(printf('%s', entry_json) AS BLOB))
      AND instr(entry_json, '\\u') = 0
      AND json_type(entry_json, '$.sessionId') = 'text'
      AND json_extract(entry_json, '$.sessionId') = current_session_id
      AND json_type(entry_json, '$.updatedAt') IN ('integer', 'real')
      AND json_extract(entry_json, '$.updatedAt') BETWEEN ${e??-Number.MAX_VALUE} AND ${e??Number.MAX_VALUE}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(entry_json)
        WHERE key IN ('sessionId', 'updatedAt', 'previousSessionId', 'usageFamilySessionIds', 'compactionCheckpoints')
        GROUP BY key HAVING count(*) > 1
      )
    THEN json_object(
      'sessionId', json_extract(entry_json, '$.sessionId'),
      'previousSessionId', json_extract(entry_json, '$.previousSessionId'),
      'usageFamilySessionIds', json_extract(entry_json, '$.usageFamilySessionIds'),
      'compactionCheckpoints', json_extract(entry_json, '$.compactionCheckpoints')
    ) END END`.as(`reference_json`)}const m=c`CASE WHEN reference_json = '{}' THEN reference_json
    WHEN reference_json IS NOT NULL
    AND json_type(reference_json, '$.previousSessionId') IN ('text', 'null')
    AND json_type(reference_json, '$.usageFamilySessionIds') IN ('array', 'null')
    AND json_type(reference_json, '$.compactionCheckpoints') IN ('array', 'null')
    AND NOT EXISTS (
      SELECT 1 FROM json_each(reference_json, '$.usageFamilySessionIds')
      WHERE type NOT IN ('text', 'null')
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(reference_json, '$.compactionCheckpoints')
      WHERE json_type(reference_json, '$.compactionCheckpoints') = 'array'
        AND CASE WHEN type = 'object' THEN
        json_type(value, '$.preCompaction') IS NOT 'object'
        OR json_type(value, '$.postCompaction') IS NOT 'object'
        OR coalesce(json_type(value, '$.sessionId'), 'null') NOT IN ('text', 'null')
        OR coalesce(json_type(value, '$.preCompaction.sessionId'), 'null') NOT IN ('text', 'null')
        OR coalesce(json_type(value, '$.postCompaction.sessionId'), 'null') NOT IN ('text', 'null')
        OR coalesce(json_type(value, '$.preCompaction.sessionFile'), 'null') NOT IN ('text', 'null')
        OR coalesce(json_type(value, '$.postCompaction.sessionFile'), 'null') NOT IN ('text', 'null')
        OR coalesce(json_type(value, '$.postCompaction.entryId'), 'null') NOT IN ('text', 'null')
        ELSE 1 END
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_tree(reference_json)
      WHERE key IS NOT NULL GROUP BY parent, key HAVING count(*) > 1
    )
    THEN reference_json END`.as(`references`),h=c`json_tree("references")`.as(`reference`),g=c`reference.type = 'text' AND (
    reference.fullkey IN ('$.sessionId', '$.previousSessionId')
    OR reference.fullkey GLOB '$.usageFamilySessionIds[[]*[]]'
    OR reference.fullkey GLOB '$.compactionCheckpoints[[]*[]].sessionId'
    OR reference.fullkey GLOB '$.compactionCheckpoints[[]*[]].preCompaction.sessionId'
    OR reference.fullkey GLOB '$.compactionCheckpoints[[]*[]].postCompaction.sessionId'
  )`;a();function collectSessionStateIdsForEntry(e){let n=[],add=e=>{let t=e?.trim();t&&n.push(t)};add(e.sessionId),add(e.previousSessionId);for(let t of e.usageFamilySessionIds??[])add(t);for(let t of f(e))add(t.sessionId),add(t.preCompaction.sessionId),add(t.postCompaction.sessionId);return t(n)}function addRetainedWindowSessionReferences(e,t,n,r,a){let s=l(e.db).selectFrom(`session_windows`).innerJoin(`session_nodes`,`session_nodes.session_key`,`session_windows.session_key`).select([`session_windows.session_id`,`session_nodes.session_key`,`session_nodes.current_session_id`,`session_nodes.updated_at`,`session_nodes.pinned_at`]).$if(a!==void 0,e=>e.select(`session_nodes.entry_json`)).where(e=>e.or([e(`session_nodes.archived_at`,`is not`,null),e(`session_nodes.pinned_at`,`is not`,null)]));r&&(s=s.where(`session_windows.session_id`,`in`,o(r)));for(let r of i(e.db,s))n.has(r.session_key)||a&&r.pinned_at===null&&r.entry_json!==void 0&&d({key:r.session_key,entry:u({...r,entry_json:r.entry_json})??void 0,preserveRecentMs:a.preserveRecentMs})||t.add(r.session_id)}function*readSessionNodeReferences(e,t,n,a=!1){let s=l(e.db),d=r(e.db),f=[...t].filter(e=>p(e)===e&&!e.includes(`\0`)&&!/[\uFFFE\uFFFF]/u.test(e)),_=s.selectFrom(`session_nodes`).select([`current_session_id`,`session_key`]).$if(a,e=>e.select(`updated_at`)).$if(a&&d,e=>e.orderBy(`session_key`,`asc`)).$if(f.length>0,e=>e.where(`session_key`,`not in`,o(f)));n?.length&&n.length<=16&&n.every(e=>p(e)===e&&!/[\0\uFFFD-\uFFFF]/u.test(e))&&(_=_.where(e=>e.or([e.or(n.map(e=>d?c`strpos(current_session_id, ${e}) > 0`:c`instr(current_session_id, ${e}) > 0`)),e(`has_optional_references`,`=`,1)])));let v=s.with(e=>e(`projected_nodes`).materialized(),()=>_.select(e=>sessionReferenceProjection(a?e.ref(`updated_at`):void 0))).with(e=>e(`reference_nodes`).materialized(),e=>e.selectFrom(`projected_nodes`).selectAll().select(m)).selectFrom(`reference_nodes`).leftJoin(h,e=>e.on(g)).select([`current_session_id`,`session_key`,`reference.atom`,`reference.fullkey`]).$if(a,e=>e.select(`updated_at`)).select(c`CASE WHEN "references" IS NULL THEN (SELECT entry_json FROM session_nodes WHERE session_nodes.session_key = reference_nodes.session_key) END`.as(`entry_json`)).$if(a,e=>e.orderBy(`session_key`,`asc`)),y=i(e.db,d?_.select(e=>[`entry_json`,e.val(null).as(`atom`),e.val(null).as(`fullkey`)]):v);for(let e of y)if(!t.has(e.session_key)){if(yield{sessionKey:e.session_key,sessionId:e.current_session_id},e.entry_json!==null){let t=u({...e,entry_json:e.entry_json});if(t)for(let n of collectSessionStateIdsForEntry(t))yield{sessionKey:e.session_key,sessionId:n}}else if(e.atom!==null&&e.fullkey!==null&&/^\$\.(sessionId|previousSessionId|usageFamilySessionIds\[\d+\]|compactionCheckpoints\[\d+\]\.(sessionId|(?:preCompaction|postCompaction)\.sessionId))$/u.test(e.fullkey)){let t=e.atom.trim();t&&(yield{sessionKey:e.session_key,sessionId:t})}}}function readReferencedSessionIds(e,t=/* @__PURE__ */ new Set,n,r){if(n?.length===0)return/* @__PURE__ */ new Set;let i=/* @__PURE__ */ new Set,a=n?new Set(n):void 0;for(let{sessionId:r}of readSessionNodeReferences(e,t,n))(!a||a.has(r))&&i.add(r);return addRetainedWindowSessionReferences(e,i,t,n,r),n?new Set(n.filter(e=>i.has(e))):i}export{readReferencedSessionIds as n,collectSessionStateIdsForEntry as t};