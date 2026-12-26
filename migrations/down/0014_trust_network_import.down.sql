-- Down for 0014_trust_network_import.sql. Applied by hand only (db-migrate.mjs applies NNNN_name.sql
-- files and has no `down`); afterwards delete the row: delete from trust_schema_migrations where version = '0014'.
-- Drops the import ledger only. Rows already imported into network_relationships, circles, circle_members,
-- circle_consent_log and network_endorsements stay: remove them first with
-- `ops:trust-network-import rollback --run <run_id>`, which needs this ledger.
drop trigger if exists trust_network_import_issue_no_truncate on trust_network_import_issue;
drop trigger if exists trust_network_import_issue_append_only on trust_network_import_issue;
drop table if exists trust_network_import_issue;
drop table if exists trust_network_import_circle_map;
drop table if exists trust_network_import_provenance;
drop table if exists trust_network_import_phase;
drop table if exists trust_network_import_run;
drop function if exists trust_network_import_issue_append_only();
