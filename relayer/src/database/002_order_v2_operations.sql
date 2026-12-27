-- SPDX-License-Identifier: Apache-2.0
-- The permanent claim also covers the calls of order escrow V2. One nonce still gets one signature.
SET LOCAL lock_timeout = '5s';
ALTER TABLE relayer_signing_requests DROP CONSTRAINT relayer_signing_requests_operation_check;
ALTER TABLE relayer_signing_requests ADD CONSTRAINT relayer_signing_requests_operation_check
 CHECK (operation IN ('create_trade', 'open_dispute', 'cancel_locked_timeout', 'refund_in_transit_timeout', 'finalize_after_dispute_window', 'finalize_after_inspection_acceptance', 'wallet_usdc_transfer', 'order_v2_fund_order', 'order_v2_approve_enrollment', 'order_v2_release_accepted', 'order_v2_release_expired', 'order_v2_protect_dispute'));
