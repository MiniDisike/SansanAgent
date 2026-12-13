import{Fn as e,In as t,cr as n,dr as r,ei as i,ir as a,nr as o,rr as s}from"./shared-worker-host-sqlite-worker-database-admission-relay-CH4cPt07.mjs";import{dt as c,ut as l}from"./shared-worker-host-session-metadata-unavailable-error-B8Z3x3VH.mjs";import{i as u,o as d,s as f}from"./shared-worker-host-kysely-sync-DVS7JgV5.mjs";import{i as p,n as m,s as h}from"./shared-worker-host-openclaw-state-db-schema-helpers-abbmtPcj.mjs";import{a as g}from"./shared-worker-host-sqlite-schema-catalog-uJzFTYWi.mjs";import{b as _,t as v}from"./shared-worker-host-json-values-SXMkfNqn.mjs";import{n as y}from"./shared-worker-host-openclaw-agent-db-contract-B6upb0_b.mjs";n(),t(),i();const b=a(e,`session_transcript_active_event_facts`,{endMarker:`-- END ACTIVE EVENT FACTS`,includeEndMarker:!1});function withoutAgentActiveEventFacts(e){return e.replace(`${b}-- END ACTIVE EVENT FACTS\n\n`,``)}const x=/CREATE TABLE "session_transcript_active_event_facts" \([\s\S]*?\n\);|ALTER TABLE "session_transcript_active_event_facts"[^;]+;/gu;function withoutAgentPostgresActiveEventFacts(e){return e.replace(RegExp(`(?:${x.source})\\n\\n`,`gu`),``)}function agentActiveEventFactsPostgresMigration(e){let t=e.match(x);if(t?.length!==2)throw Error(`Active event facts table or foreign key is missing`);return t.join(`

`)}n(),t();const S=a(e,`session_transcript_cold_archive_chunks`);function withoutAgentColdArchiveChunks(e){return e.replace(`${S}\n\n`,``)}function withoutAgentPostgresColdArchiveChunks(e){return e.replace(/CREATE TABLE "session_transcript_cold_archive_chunks" \([\s\S]*?\n\);\n\n/gu,``).replace(/ALTER TABLE "session_transcript_cold_archive_chunks" [^\n]+\n\n/gu,``)}function agentColdArchiveChunksPostgresMigration(e){return(e.match(/CREATE TABLE "session_transcript_cold_archive_chunks" \([\s\S]*?\n\);|ALTER TABLE "session_transcript_cold_archive_chunks" [^\n]+/gu)??[]).join(`

`)}c(),o(),n(),t();function withoutAgentColdNavigation(e){return e.replace(/\s+OR \(\s+event_json IS NULL AND event_zstd IS NULL\s+AND event_utf8_bytes IS NOT NULL\s+AND event_utf8_bytes BETWEEN 1 AND 4194304\s+AND navigation_json IS NOT NULL\s+\)/u,``)}function withoutAgentPostgresColdNavigation(e){return e.replace(` OR ("event_json" IS NULL AND "event_zstd" IS NULL AND "event_utf8_bytes" IS NOT NULL AND ("event_utf8_bytes" BETWEEN 1 AND 4194304) AND "navigation_json" IS NOT NULL)`,``)}function agentColdNavigationPostgresMigration(e){let t=e.match(/ {2}CHECK \([^\n]*"event_zstd" IS NOT NULL[^\n]+/u)?.[0];if(!t)throw Error(`Cold navigation payload constraint is missing`);return`ALTER TABLE "transcript_events" DROP CONSTRAINT "transcript_events_check";
    ALTER TABLE "transcript_events" ADD CONSTRAINT "transcript_events_check" ${t.trim().replace(/,$/u,``)};`}function migrateAgentColdNavigationInTransaction(t){let n=`transcript_events`,i=l(t).tableSql.get(n);if(!i)throw Error(`Cold navigation migration requires the transcript table`);let o=a(e,n),c=s(o,n).constraints.find(e=>e.includes(`event_zstd IS NOT NULL`));if(!c)throw Error(`Cold navigation payload constraint is missing`);let u=withoutAgentColdNavigation(c),d=r(i);if(d.includes(c))return;if(!d.includes(u))throw Error(`Cold navigation migration cannot identify the prior payload constraint`);let f=d.replace(/^CREATE TABLE (?:IF NOT EXISTS )?(?:"transcript_events"|transcript_events)/u,`CREATE TABLE "transcript_events"`).replace(u,c);g(t,n,f)}n(),t();const C=`session_creation_operations`,w=a(e,C,{endMarker:`-- END SESSION CREATION OPERATIONS`,includeEndMarker:!1});function withoutAgentCreationOperations(e){return e.replace(`${w}-- END SESSION CREATION OPERATIONS\n\n`,``)}const T=/CREATE TABLE "session_creation_operations" \([\s\S]*?\n\);|CREATE INDEX "idx_agent_(?:session_creation_operations_expiry|session_input_completions_session_key|conversation_deliveries_source_session)"[^;]+;/gu;function withoutAgentPostgresCreationOperations(e){return e.replace(RegExp(`(?:${T.source})\\n\\n`,`gu`),``)}function agentCreationOperationsPostgresMigration(e){let t=e.match(T);if(t?.length!==4)throw Error(`Session creation receipt table or schema-40 index is missing`);return t.join(`

`)}function withLegacyAgentIndexes(e){return e.replace(`CREATE INDEX IF NOT EXISTS idx_agent_session_nodes_label`,`CREATE INDEX IF NOT EXISTS idx_agent_session_nodes_last_interaction_at
  ON session_nodes(last_interaction_at DESC, session_key);

CREATE INDEX IF NOT EXISTS idx_agent_session_nodes_label`).replace(`CREATE TABLE IF NOT EXISTS board_tabs (`,`CREATE INDEX IF NOT EXISTS idx_agent_session_reactions_message
  ON session_reactions(session_key, session_id, message_id);

CREATE TABLE IF NOT EXISTS board_tabs (`)}function withLegacyAgentPostgresIndexes(e){return`${e}
    ALTER FUNCTION openclaw_transcript_navigation_check(text)
      CALLED ON NULL INPUT RESET search_path;
    CREATE INDEX "idx_agent_session_nodes_last_interaction_at"
      ON "session_nodes" (("last_interaction_at") DESC NULLS LAST,
        ("session_key") ASC NULLS FIRST);
    CREATE INDEX "idx_agent_session_reactions_message"
      ON "session_reactions" (("session_key") ASC NULLS FIRST,
        ("session_id") ASC NULLS FIRST, ("message_id") ASC NULLS FIRST);
  `}const E=`
  DROP INDEX IF EXISTS idx_agent_session_nodes_last_interaction_at;
  DROP INDEX IF EXISTS idx_agent_session_reactions_message;
`;i(),p();const D=`access TEXT CHECK (access IS NULL OR access IN ('read', 'suggest', 'send'))`;function getAgentMemberAccessMinReader(){return y(D)?43:44}function withoutAgentMemberAccess(e){return e.replace(`  ${D},\n`,``)}function withoutAgentPostgresMemberAccess(e){return e.replace(/(CREATE TABLE "session_members" \()[\s\S]*?\n\);/u,e=>e.replace(`  "access" text COLLATE "C",
`,``).replace(`,
  CHECK ("access" IS NULL OR ("access" IN ('read', 'suggest', 'send')))`,``))}function migrateAgentMemberAccessInTransaction(e){m(e,`session_members`,D)}const O=`ALTER TABLE session_members ADD COLUMN ${D.replace(`TEXT`,`TEXT COLLATE "C"`)};`,k=[`memory_index_sources`,`memory_index_chunks`],A=[`insert`,`update`,`delete`],j=k.flatMap(e=>A.map(t=>({name:`${e}_revision_after_${t}`,table:e,sql:`CREATE TRIGGER IF NOT EXISTS ${e}_revision_after_${t}
AFTER ${t.toUpperCase()} ON ${e}
BEGIN
  UPDATE memory_index_state SET revision = revision + 1 WHERE id = 1;
END;`})));j.map(e=>e.name);function withLegacyAgentMemoryRevisionTriggers(e){let t=j.map(e=>e.sql).join(`

`);return e.replace(`CREATE INDEX IF NOT EXISTS idx_memory_embedding_cache_updated_at`,`${t}\n\nCREATE INDEX IF NOT EXISTS idx_memory_embedding_cache_updated_at`)}function withLegacyAgentPostgresMemoryRevisionTriggers(e){return`${e}\n${k.map(e=>`CREATE FUNCTION "openclaw_${e}_trigger"() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $trigger$
BEGIN
  UPDATE memory_index_state SET revision = revision + 1 WHERE id = 1;
  RETURN NULL;
END;
$trigger$;
${A.map(t=>`CREATE TRIGGER "${e}_revision_after_${t}" AFTER ${t.toUpperCase()} ON "${e}" FOR EACH ROW EXECUTE FUNCTION "openclaw_${e}_trigger"();`).join(`
`)}`).join(`

`)}`}const M=k.flatMap(e=>A.map(t=>`DROP TRIGGER IF EXISTS ${e}_revision_after_${t};`)).join(`
`),N=k.map(e=>`${A.map(t=>`DROP TRIGGER IF EXISTS ${e}_revision_after_${t} ON ${e};`).join(`
`)}
DROP FUNCTION IF EXISTS openclaw_${e}_trigger();`).join(`
`);v(),f(),p(),i();function withoutAgentPendingInputEndings(e){return e.replace(`  end_cause TEXT,
`,``).replace(`  origin_source_json TEXT,
`,``)}function withoutAgentPostgresPendingInputEndings(e){return e.replace(`  "end_cause" text COLLATE "C",
`,``).replace(`  "origin_source_json" text COLLATE "C",
`,``)}function migrateAgentPendingInputEndingsInTransaction(e){if(!h(e,`session_pending_inputs`))return;m(e,`session_pending_inputs`,`end_cause TEXT`),m(e,`session_pending_inputs`,`origin_source_json TEXT`);let t=d(e);u(e,t.updateTable(`session_pending_inputs`).set({end_cause:`user-stop`}).where(`state`,`=`,`cancelled`).where(`end_cause`,`is`,null).where(t=>t.or([t(_(e,t.ref(`message_json`),t.val(`$.__openclaw.pendingInputCancelledByUser`)),`=`,`true`),t(_(e,t.ref(`message_json`),t.val(`$.display`)),`=`,`false`)])))}const P=`
DO $pending_input_endings$
BEGIN
  IF to_regclass('session_pending_inputs') IS NOT NULL THEN
    ALTER TABLE session_pending_inputs ADD COLUMN end_cause TEXT COLLATE "C";
    ALTER TABLE session_pending_inputs ADD COLUMN origin_source_json TEXT COLLATE "C";
    UPDATE session_pending_inputs SET end_cause = 'user-stop'
      WHERE state = 'cancelled' AND end_cause IS NULL AND (
        message_json::jsonb #> '{__openclaw,pendingInputCancelledByUser}' = 'true'::jsonb
        OR message_json::jsonb -> 'display' = 'false'::jsonb
      );
  END IF;
END
$pending_input_endings$;
`;n(),t(),i();const F=a(e,`agent_tool_usage`,{endMarker:`-- END AGENT TOOL USAGE`,includeEndMarker:!1});function withoutAgentToolUsage(e){return e.replace(`${F}-- END AGENT TOOL USAGE\n\n`,``)}const I=/CREATE TABLE "agent_tool_usage" \([\s\S]*?\n\);/u;function withoutAgentPostgresToolUsage(e){return e.replace(RegExp(`${I.source}\\n\\n`,`u`),``)}function agentToolUsagePostgresMigration(e){let t=e.match(I)?.[0];if(!t)throw Error(`Agent tool usage table is missing`);return t}function withoutTrajectoryPayloadColumns(e){return e.replace(`  event_utf8_bytes INTEGER,
  event_payload BLOB,
  event_codec TEXT,
`,``).replace(`COALESCE(event_utf8_bytes, octet_length(event_json))`,`octet_length(event_json)`)}function withLegacyAgentPostgresTrajectoryStorage(e){return e.replace(`  "event_utf8_bytes" bigint,
  "event_payload" bytea,
  "event_codec" text COLLATE "C",
`,``).replaceAll(`coalesce("event_utf8_bytes", octet_length("event_json"))`,`octet_length("event_json")`)}const L=`
  ALTER TABLE "trajectory_runtime_events" ADD COLUMN "event_utf8_bytes" bigint;
  ALTER TABLE "trajectory_runtime_events" ADD COLUMN "event_payload" bytea;
  ALTER TABLE "trajectory_runtime_events" ADD COLUMN "event_codec" text COLLATE "C";
  DROP INDEX "idx_agent_trajectory_runtime_run";
  CREATE INDEX "idx_agent_trajectory_runtime_run"
    ON "trajectory_runtime_events" (("session_id") ASC NULLS FIRST,
      ("run_id") ASC NULLS FIRST, ("created_at") ASC NULLS FIRST,
      (COALESCE("event_utf8_bytes", octet_length("event_json"))) ASC NULLS FIRST);
`;function migrateAgentTrajectoryStorageInTransaction(e){e.exec(`
    ALTER TABLE trajectory_runtime_events ADD COLUMN event_utf8_bytes INTEGER;
    ALTER TABLE trajectory_runtime_events ADD COLUMN event_payload BLOB;
    ALTER TABLE trajectory_runtime_events ADD COLUMN event_codec TEXT;
    DROP INDEX idx_agent_trajectory_runtime_run;
    CREATE INDEX idx_agent_trajectory_runtime_run
      ON trajectory_runtime_events(session_id, run_id, created_at,
        COALESCE(event_utf8_bytes, octet_length(event_json)));
  `)}export{agentColdNavigationPostgresMigration as A,withoutAgentActiveEventFacts as B,withLegacyAgentIndexes as C,agentCreationOperationsPostgresMigration as D,C as E,agentColdArchiveChunksPostgresMigration as F,withoutAgentColdArchiveChunks as I,withoutAgentPostgresColdArchiveChunks as L,withoutAgentColdNavigation as M,withoutAgentPostgresColdNavigation as N,withoutAgentCreationOperations as O,S as P,b as R,E as S,w as T,withoutAgentPostgresActiveEventFacts as V,O as _,F as a,withoutAgentMemberAccess as b,withoutAgentToolUsage as c,withoutAgentPendingInputEndings as d,withoutAgentPostgresPendingInputEndings as f,withLegacyAgentPostgresMemoryRevisionTriggers as g,withLegacyAgentMemoryRevisionTriggers as h,withoutTrajectoryPayloadColumns as i,migrateAgentColdNavigationInTransaction as j,withoutAgentPostgresCreationOperations as k,P as l,M as m,migrateAgentTrajectoryStorageInTransaction as n,agentToolUsagePostgresMigration as o,N as p,withLegacyAgentPostgresTrajectoryStorage as r,withoutAgentPostgresToolUsage as s,L as t,migrateAgentPendingInputEndingsInTransaction as u,getAgentMemberAccessMinReader as v,withLegacyAgentPostgresIndexes as w,withoutAgentPostgresMemberAccess as x,migrateAgentMemberAccessInTransaction as y,agentActiveEventFactsPostgresMigration as z};