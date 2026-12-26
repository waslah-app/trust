-- ============================================================================
-- Purpose: the ledger of the trust-network import from CORE (owner directive 2026-12-26 §5;
--   docs/migration/TRUST_OWNERSHIP_MIGRATION.md step 4; mapping in
--   docs/migration/TRUST_NETWORK_IMPORT_MAPPING.md). Importer: src/migration/trust-network-import.ts.
--
-- Five tables, none of which holds a CORE identity id (Trust never stores one; CORE translates
-- identity ids into Trust account ids before the batch leaves CORE):
--   - trust_network_import_run         one row per run of one batch (sha256 of the batch file);
--                                      at most one open (running/failed) run per batch, which is
--                                      what makes an interrupted run resumable instead of repeated.
--   - trust_network_import_phase       one row per (run, phase): started, completed or failed, with counts.
--   - trust_network_import_provenance  the idempotency key: (source_system, source_table, source_row_key)
--                                      is unique, and every destination write commits in the same
--                                      transaction as its provenance row. A re-run finds the key and
--                                      writes nothing; a changed source row is reported as drift.
--   - trust_network_import_circle_map  (source_system, CORE circle id) -> the new Trust circle id.
--   - trust_network_import_issue       orphans, conflicts, expired invitations, duplicates, drift:
--                                      append-only, one row per (run, table, key, kind).
--
-- source_row_key holds Trust account ids and CORE circle/consent uuids only (checked below).
-- The destination tables (0001) are not altered, so the runtime and the schema-drift comparison
-- see the same shapes as before. Rollback of the schema: migrations/down/0014_trust_network_import.down.sql
-- (kept outside migrations/*.sql so that db-migrate.mjs, the compose smoke count and the
-- schema-drift tool, which all read only the top level, never see it; applied by hand only).
-- Rolling back imported *data* is `ops:trust-network-import rollback`, which uses the provenance.
-- ============================================================================

create table if not exists trust_network_import_run (
  run_id         uuid primary key,
  source_system  text not null check (source_system = 'core'),
  batch_format   text not null check (batch_format = 'wasla.trust-network-export.v1'),
  batch_sha256   text not null check (batch_sha256 ~ '^[0-9a-f]{64}$'),
  export_id      uuid not null,
  as_of          timestamptz not null,
  state          text not null check (state in ('running', 'failed', 'completed', 'rolled_back')),
  attempts       integer not null default 1 check (attempts >= 1),
  started_at     timestamptz not null,
  updated_at     timestamptz not null,
  finished_at    timestamptz,
  last_error     text check (last_error is null or length(last_error) <= 300),
  summary        jsonb check (summary is null or jsonb_typeof(summary) = 'object'),
  -- The operator declared an empty batch as expected (--allow-empty); without it an empty batch is refused before any write.
  allow_empty    boolean not null default false,
  check ((state in ('completed', 'rolled_back')) = (finished_at is not null))
);
create unique index if not exists trust_network_import_run_one_open
  on trust_network_import_run (batch_sha256) where state in ('running', 'failed');
comment on table trust_network_import_run is
  'One run of the CORE trust-network import for one batch file (sha256). At most one open run per batch: a rerun resumes it.';

create table if not exists trust_network_import_phase (
  run_id       uuid not null references trust_network_import_run(run_id),
  phase        text not null check (phase in ('validate', 'accounts', 'relationships', 'circles', 'circle_members',
                                              'consent_log', 'endorsements', 'verify', 'rollback')),
  state        text not null check (state in ('running', 'completed', 'failed')),
  attempts     integer not null default 1 check (attempts >= 1),
  started_at   timestamptz not null,
  finished_at  timestamptz,
  counts       jsonb not null default '{}'::jsonb check (jsonb_typeof(counts) = 'object'),
  primary key (run_id, phase),
  check ((state = 'completed') = (finished_at is not null))
);

create table if not exists trust_network_import_provenance (
  source_system   text not null check (source_system = 'core'),
  source_table    text not null check (source_table in ('trust_relationship', 'trust_circle', 'trust_circle_member',
                                                         'trust_consent_log', 'trust_endorsement')),
  source_row_key  text not null check (source_row_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$'),
  dest_table      text not null check (dest_table in ('network_relationships', 'circles', 'circle_members',
                                                       'circle_consent_log', 'network_endorsements')),
  dest_key        jsonb not null check (jsonb_typeof(dest_key) = 'object'),
  content_sha256  text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  outcome         text not null check (outcome in ('inserted', 'merged', 'kept_destination')),
  prior           jsonb check (prior is null or jsonb_typeof(prior) = 'object'),
  run_id          uuid not null references trust_network_import_run(run_id),
  recorded_at     timestamptz not null,
  primary key (source_system, source_table, source_row_key),
  check ((outcome = 'merged') = (prior is not null))
);
create index if not exists trust_network_import_provenance_run on trust_network_import_provenance (run_id);
comment on table trust_network_import_provenance is
  'Idempotency key of the CORE import: one row per source row ever applied, committed with the destination write. No CORE identity id: keys are Trust account ids and CORE circle/consent uuids.';

create table if not exists trust_network_import_circle_map (
  source_system     text not null check (source_system = 'core'),
  source_circle_id  uuid not null,
  circle_id         uuid not null unique references circles(id) on delete cascade,
  run_id            uuid not null references trust_network_import_run(run_id),
  primary key (source_system, source_circle_id)
);
comment on table trust_network_import_circle_map is
  'CORE circle id -> regenerated Trust circle id (migration plan §4). Removed with the circle.';

create table if not exists trust_network_import_issue (
  id              bigserial primary key,
  run_id          uuid not null references trust_network_import_run(run_id),
  phase           text not null,
  source_table    text not null,
  source_row_key  text not null check (length(source_row_key) between 1 and 200),
  kind            text not null check (kind in ('orphan', 'conflict', 'expired', 'duplicate', 'drift')),
  reason          text not null check (reason ~ '^[a-z_]{1,64}$'),
  detail          jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  recorded_at     timestamptz not null,
  unique (run_id, source_table, source_row_key, kind)
);

create or replace function trust_network_import_issue_append_only() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end;
$$;

drop trigger if exists trust_network_import_issue_append_only on trust_network_import_issue;
create trigger trust_network_import_issue_append_only
  before update or delete on trust_network_import_issue
  for each row execute function trust_network_import_issue_append_only();

drop trigger if exists trust_network_import_issue_no_truncate on trust_network_import_issue;
create trigger trust_network_import_issue_no_truncate
  before truncate on trust_network_import_issue
  for each statement execute function trust_network_import_issue_append_only();
