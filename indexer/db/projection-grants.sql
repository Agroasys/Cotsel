-- The migration owner applies this allowlist after bootstrap and migration.
-- Compose supplies its configured identities. Terraform uses the staging names.
DO $grants$
DECLARE
  relation_name text;
  sequence_name text;
  writer text := coalesce(current_setting('cotsel.indexer_runtime', true), 'cotsel_indexer_app');
  reader text := coalesce(current_setting('cotsel.indexer_reader', true), 'cotsel_indexer_reader');
BEGIN
  IF writer = reader OR current_user IN (writer, reader) OR writer = '' OR reader = '' THEN
    RAISE EXCEPTION 'Indexer migration, runtime and reader identities must be distinct';
  END IF;
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I, %I', writer, reader);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I, %I', writer, reader);
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I, %I', writer, reader);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I, %I', writer, reader);
  FOR relation_name IN SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    IF relation_name IN (
      'trade', 'trade_event', 'overview_snapshot', 'dispute_proposal', 'dispute_event',
      'oracle_event', 'oracle_update_proposal', 'admin_change_proposal', 'admin_event',
      'system_event', 'order_escrow_v2_event'
    ) THEN
      EXECUTE format('GRANT SELECT ON public.%I TO %I', relation_name, reader);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO %I', relation_name, writer);
    ELSIF relation_name IN ('notification_outbox', 'indexer_quarantined_log') THEN
      IF relation_name = 'indexer_quarantined_log' THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE (reason, error_message, abi_fingerprint,
          event_name, last_seen_at, occurrences, status, resolved_at, resolution_note)
          ON public.indexer_quarantined_log TO %I', writer);
        -- Recurrence may reopen a hold. Only the owner can resolve it.
        ALTER TABLE public.indexer_quarantined_log ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS indexer_record_hold ON public.indexer_quarantined_log;
        EXECUTE format('CREATE POLICY indexer_record_hold ON public.indexer_quarantined_log
          TO %I USING (status IN (''UNRESOLVED'', ''RESOLVED''))
          WITH CHECK (status = ''UNRESOLVED'' AND resolved_at IS NULL AND resolution_note IS NULL)', writer);
      ELSE
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.notification_outbox TO %I', writer);
      END IF;
      sequence_name := pg_get_serial_sequence('public.' || relation_name, 'id');
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO %I', sequence_name, writer);
    ELSIF relation_name IN ('escrow_indexer_deployment', 'indexer_event_identity', 'indexer_quarantine_observation', 'indexer_rebuild_hold') THEN
      EXECUTE format('GRANT SELECT, INSERT ON public.%I TO %I', relation_name, writer);
    ELSIF relation_name = 'migrations' THEN
      EXECUTE format('GRANT SELECT ON public.migrations TO %I', writer);
      sequence_name := pg_get_serial_sequence('public.migrations', 'id');
      IF sequence_name IS NOT NULL THEN
        EXECUTE format('GRANT SELECT ON SEQUENCE %s TO %I', sequence_name, writer);
      END IF;
    END IF;
  END LOOP;
END
$grants$;
