-- Stop Oracle mutation workers before applying this transactional migration.
-- Order escrow V2 shares this table because both protocols use the same Oracle signer and nonce.
SET LOCAL lock_timeout='5s';
ALTER TABLE oracle_triggers
 ADD COLUMN order_action jsonb,
 ADD COLUMN order_instruction_digest text,
 -- The exact signed bytes. Sending them again can never create a second transaction.
 ADD COLUMN order_signed_transaction text,
 -- One nonce admits one transaction, so a final one ends every other dispatch with the same nonce.
 ADD COLUMN dispatch_nonce bigint CHECK (dispatch_nonce >= 0),
 -- A later V2 dispatch that took the nonce of this one.
 ADD COLUMN displaced_by text REFERENCES oracle_triggers(idempotency_key);
ALTER TABLE oracle_triggers ADD CONSTRAINT oracle_order_dispatch_shape CHECK (
 CASE WHEN order_action IS NULL
  THEN order_signed_transaction IS NULL AND displaced_by IS NULL AND dispatch_nonce IS NULL
  ELSE (order_signed_transaction IS NULL) = (dispatch_nonce IS NULL) END);
DROP INDEX one_unresolved_oracle_dispatch_per_signer;
-- A V2 row that ended without a hash was never broadcast, because the hash is stored first.
CREATE UNIQUE INDEX one_unresolved_oracle_dispatch_per_signer ON oracle_triggers(dispatch_signer_scope)
 WHERE dispatch_started_at IS NOT NULL AND dispatch_finality_evidence IS NULL AND displaced_by IS NULL
 AND (order_action IS NOT NULL AND tx_hash IS NULL AND status='TERMINAL_FAILURE') IS NOT TRUE;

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
 'ORDER_V2_HOLD_CORRECTION',
 'ORDER_V2_RESOLVE_CORRECTION'
));
ALTER TABLE oracle_triggers ADD CONSTRAINT oracle_order_instruction_shape CHECK ((
 (trigger_type NOT LIKE 'ORDER\_V2\_%' AND order_action IS NULL AND order_instruction_digest IS NULL)
 OR (trigger_type='ORDER_V2_' || upper(order_action->>'type')
   AND order_instruction_digest ~ '^0x[0-9a-f]{64}$'
   AND action_key LIKE 'order\_v2:%')
) IS TRUE);

-- An action still has one original dispatch. The only exceptions are a V2 transaction that two witnesses
-- saw finalized and reverted, one whose nonce another finalized transaction used, and one that was never
-- signed. None of them changed anything, so a new instruction may follow.
DROP INDEX one_original_oracle_dispatch_per_action;
CREATE UNIQUE INDEX one_original_oracle_dispatch_per_action ON oracle_triggers(action_key)
 WHERE dispatch_started_at IS NOT NULL
 AND (order_action IS NOT NULL AND (dispatch_finality_evidence->>'receiptStatus'='0'
  OR ((displaced_by IS NOT NULL OR tx_hash IS NULL) AND dispatch_finality_evidence IS NULL
   AND status='TERMINAL_FAILURE'))) IS NOT TRUE;

CREATE OR REPLACE FUNCTION preserve_oracle_funded_binding() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.order_action IS NOT NULL THEN
   IF jsonb_typeof(NEW.funded_binding) IS DISTINCT FROM 'object' OR
    NEW.funded_binding->>'scopeVersion' IS DISTINCT FROM 'agroasys.order-funding-binding.v2' OR
    NEW.funded_binding->>'orderKey' IS DISTINCT FROM NEW.trade_id OR
    (NEW.funded_binding ?& ARRAY['chainId','escrowAddress','tokenAddress','agreementDigest','policyHash','policy','ricardianHash','revision','buyerAddress','supplierAddress','totalAmount','logisticsAmount','platformFeesAmount','firstTranche','finalTranche','fundingTransactionHash','fundingBlockNumber','fundingBlockHash']) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'complete_original_funded_binding_required';
   END IF;
   RETURN NEW;
  END IF;
  IF jsonb_typeof(NEW.funded_binding) IS DISTINCT FROM 'object' OR
   NEW.funded_binding->>'scopeVersion' IS DISTINCT FROM 'agroasys.funded-settlement-binding.v1' OR
   NEW.funded_binding->>'tradeId' IS DISTINCT FROM NEW.trade_id OR
   (NEW.funded_binding ?& ARRAY['ownerServiceId','sourceOperationId','phase','chainId','escrowAddress','tokenAddress','buyerAddress','supplierAddress','ricardianHash','totalAmount','logisticsAmount','platformFeesAmount','supplierFirstTranche','supplierSecondTranche','supplierPayoutAmount','treasuryAccrualAmount','buyerRefundAmount','fundingTransactionHash','fundingBlockNumber','fundingBlockHash','originalFundingFingerprint']) IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'complete_original_funded_binding_required';
  END IF;
  RETURN NEW;
 END IF;
 IF TG_OP='DELETE' THEN
  IF OLD.funded_binding IS NOT NULL THEN RAISE EXCEPTION 'oracle_funded_binding_is_retained'; END IF;
  RETURN OLD;
 END IF;
 IF NEW.funded_binding IS DISTINCT FROM OLD.funded_binding OR
   ROW(NEW.order_action,NEW.order_instruction_digest) IS DISTINCT FROM ROW(OLD.order_action,OLD.order_instruction_digest) OR
   OLD.funded_binding IS NOT NULL AND ROW(NEW.trade_id,NEW.trigger_type,NEW.action_key,NEW.request_id,NEW.idempotency_key) IS DISTINCT FROM ROW(OLD.trade_id,OLD.trigger_type,OLD.action_key,OLD.request_id,OLD.idempotency_key) THEN
  RAISE EXCEPTION 'oracle_funded_binding_is_immutable';
 END IF;
 RETURN NEW;
END; $$;
