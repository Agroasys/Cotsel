-- SPDX-License-Identifier: Apache-2.0
-- Order escrow V2 reserves relayer nonces in the same table as V1, so neither can take one from the other.
SET LOCAL lock_timeout = '5s';
ALTER TABLE gasless_nonce_reservations DROP CONSTRAINT gasless_nonce_reservations_resource_type_check;
ALTER TABLE gasless_nonce_reservations ADD CONSTRAINT gasless_nonce_reservations_resource_type_check
 CHECK (resource_type IN ('settlement_handoff', 'platform_transfer', 'order_v2_command'));
