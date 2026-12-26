-- Run as the indexer migration owner during bootstrap and after TypeORM creates tables.
-- New public tables are private until their purpose is declared here.
DO $grants$
DECLARE
  relation_name text;
  ledger_sequence text;
BEGIN
  IF current_user <> 'cotsel_indexer_migrator' THEN
    RETURN;
  END IF;

  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM cotsel_indexer_app, cotsel_indexer_reader;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM cotsel_indexer_app, cotsel_indexer_reader;
  FOR relation_name IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    IF relation_name IN (
      'trade', 'trade_event', 'overview_snapshot', 'dispute_proposal', 'dispute_event',
      'oracle_event', 'oracle_update_proposal', 'admin_change_proposal', 'admin_event',
      'system_event', 'order_escrow_v2_event'
    ) THEN
      EXECUTE format('GRANT SELECT ON public.%I TO cotsel_indexer_reader', relation_name);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO cotsel_indexer_app', relation_name);
    ELSIF relation_name IN ('notification_outbox', 'indexer_quarantined_log') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO cotsel_indexer_app', relation_name);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO cotsel_indexer_app',
        pg_get_serial_sequence('public.' || relation_name, 'id'));
    ELSIF relation_name = 'escrow_indexer_deployment' THEN
      GRANT SELECT, INSERT ON public.escrow_indexer_deployment TO cotsel_indexer_app;
    ELSIF relation_name = 'migrations' THEN
      GRANT SELECT ON public.migrations TO cotsel_indexer_app;
      -- The read-only recovery manifest records the sequence state.
      ledger_sequence := pg_get_serial_sequence('public.migrations', 'id');
      IF ledger_sequence IS NOT NULL THEN
        EXECUTE format('GRANT SELECT ON SEQUENCE %s TO cotsel_indexer_app', ledger_sequence);
      END IF;
    END IF;
  END LOOP;
END
$grants$;
