-- Stop Oracle mutation workers before applying this transactional migration.
-- Admits the review of loss documents that a delivery term can sign. No stored row changes.
SET LOCAL lock_timeout='5s';
ALTER TABLE oracle_triggers DROP CONSTRAINT check_trigger_type;
ALTER TABLE oracle_triggers ADD CONSTRAINT check_trigger_type CHECK (trigger_type IN (
 'RELEASE_STAGE_1',
 'CONFIRM_ARRIVAL',
 'CONFIRM_INSPECTION_AVAILABLE_STANDARD',
 'CONFIRM_INSPECTION_AVAILABLE_PACKAGED_LOCAL',
 'FINALIZE_AFTER_INSPECTION_ACCEPTANCE',
 'FINALIZE_TRADE',
 'ORDER_V2_RELEASE_ORIGIN',
 'ORDER_V2_CONFIRM_DISPATCH',
 'ORDER_V2_RECORD_NOTICE',
 'ORDER_V2_REFUND_UNPERFORMED',
 'ORDER_V2_OPEN_INSPECTION',
 'ORDER_V2_OPEN_LOSS_REVIEW',
 'ORDER_V2_HOLD_CORRECTION',
 'ORDER_V2_RESOLVE_CORRECTION'
));
