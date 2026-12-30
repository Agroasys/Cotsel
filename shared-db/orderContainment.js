'use strict';
const crypto = require('node:crypto');
const { canonicalJson } = require('./reconciliationEvidence');
const schema = 'cotsel.order-containment.v1';
const MAX_AGE_MS = 30_000;
const CLOCK_SKEW_MS = 5_000;
const bytes = (value) => Buffer.from(canonicalJson(value), 'utf8');

async function attestOrderContainment(
  { chainId, escrowAddress, orderKey },
  containment,
  { challenge, signer, now = Date.now() },
) {
  if (!/^[a-f0-9]{64}$/.test(challenge)) throw new Error('Invalid evidence challenge');
  const payload = {
    schema,
    challenge,
    order: { chainId, escrowAddress, orderKey },
    containment: containment && {
      incidentReference: containment.incidentReference,
      state: containment.state,
    },
    issuedAt: now,
  };
  const signature = await signer.sign(bytes(payload));
  return { payload, keyId: signer.keyId, signature: signature.toString('base64') };
}

/** The challenge is new for each question, so an answer from before an incident cannot be used again. */
function readOrderContainment(
  response,
  { chainId, escrowAddress, orderKey },
  { challenge, publicKeys, now = Date.now() },
) {
  const { payload, keyId, signature } = response ?? {};
  const key = publicKeys.get(keyId);
  const order = payload?.order;
  const containment = payload?.containment;
  const known =
    containment === null ||
    (['CONTAINED', 'RECONCILED_PENDING_APPROVAL'].includes(containment?.state) &&
      typeof containment.incidentReference === 'string');
  if (
    !key ||
    !known ||
    typeof signature !== 'string' ||
    payload.schema !== schema ||
    payload.challenge !== challenge ||
    order?.chainId !== chainId ||
    order.escrowAddress !== escrowAddress ||
    order.orderKey !== orderKey ||
    !Number.isSafeInteger(payload.issuedAt) ||
    payload.issuedAt > now + CLOCK_SKEW_MS ||
    now - payload.issuedAt > MAX_AGE_MS ||
    !crypto.verify('sha256', bytes(payload), key, Buffer.from(signature, 'base64'))
  )
    throw new Error('The containment answer does not verify');
  return containment;
}
module.exports = { attestOrderContainment, readOrderContainment };
