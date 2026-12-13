-- Run with psql after the standalone pairing migration. The journaled DDL is
-- the source of truth. This script does not claim a Drizzle baseline.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = public;
SELECT to_regclass('public.device_execution') IS NULL AS needs_execution \gset
\if :needs_execution
  \ir ../0001_device_execution.sql
\endif
COMMIT;
