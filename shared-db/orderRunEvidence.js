// SPDX-License-Identifier: Apache-2.0
'use strict';

// Signed reviews of a whole order escrow V2 deployment. The signature covers the complete result, so a verifier
// reads the manifest and nothing beside it.
const crypto = require('node:crypto');
const { manifestBytes } = require('./reconciliationEvidence');

const ORDER_RUN_SCHEMA = 'cotsel.order-escrow-v2-run.v1';

/**
 * Pure. `row` is one row of reconcile_order_runs. The deployment is part of the check, because a genuine run of
 * another escrow says nothing about this one.
 */
function verifyOrderRun(row, publicKeys, { chainId, escrowAddress, codehash }) {
  const { manifest } = row;
  if (!manifest || typeof row.signature !== 'string') return { ok: false, reason: 'unsigned' };
  const key = publicKeys.get(row.key_id);
  if (!key) return { ok: false, reason: 'unknown_key' };
  let genuine;
  try {
    genuine = crypto.verify(
      'sha256',
      manifestBytes(manifest),
      key,
      Buffer.from(row.signature, 'base64'),
    );
  } catch {
    genuine = false;
  }
  if (!genuine) return { ok: false, reason: 'bad_signature' };
  if (
    manifest.schemaVersion !== ORDER_RUN_SCHEMA ||
    manifest.keyId !== row.key_id ||
    manifest.runKey !== row.run_key ||
    // A run without the export that it compared with the chain does not say whose view it confirms.
    !manifest.fundingExport?.exportId ||
    !Number.isFinite(Date.parse(manifest.fundingExport.cutoff))
  )
    return { ok: false, reason: 'manifest_invalid' };
  if (
    manifest.chainId !== String(chainId) ||
    manifest.escrowAddress !== escrowAddress.toLowerCase() ||
    manifest.codehash !== codehash
  )
    return { ok: false, reason: 'other_deployment' };
  return { ok: true, manifest };
}

module.exports = { ORDER_RUN_SCHEMA, verifyOrderRun };
