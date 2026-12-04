import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const sha256Bytes = (value) => createHash('sha256').update(value).digest('hex');
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function utcTimestamp(value, label) {
  assert.match(value, UTC, `${label} must be a UTC ISO-8601 timestamp`);
  const time = Date.parse(value);
  assert.ok(Number.isFinite(time), `${label} is invalid`);
  assert.equal(
    new Date(time).toISOString().slice(0, 19),
    value.slice(0, 19),
    `${label} is invalid`,
  );
  return time;
}
export function exactKeys(value, keys, name) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${name} is required`);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...keys].sort(),
    `${name} has missing or unexpected fields`,
  );
}

function reference(ref) {
  exactKeys(ref, ['uri', 'versionId', 'sha256'], 'Archive reference');
  assert.match(
    ref.uri,
    /^s3:\/\/[a-z0-9][a-z0-9.-]+\/[^?#\s]+$/,
    'Archive must identify an S3 object',
  );
  assert.ok(
    typeof ref.versionId === 'string' &&
      /^[A-Za-z0-9+/=._-]{1,1024}$/.test(ref.versionId) &&
      ref.versionId !== 'null',
    'Immutable archive version is required',
  );
  assert.match(ref.sha256, /^[0-9a-f]{64}$/, 'Archive SHA256 is required');
}

export function archiveCacheFilename(ref) {
  reference(ref);
  return sha256Bytes(JSON.stringify([ref.uri, ref.versionId, ref.sha256])) + '.json';
}

/** An offline reader verifies retained bytes; it makes no AWS custody assertion. */
export function cachedArchiveReader(directory) {
  return async (ref) => {
    const envelope = JSON.parse(
      await readFile(path.join(directory, archiveCacheFilename(ref)), 'utf8'),
    );
    exactKeys(envelope, ['reference', 'base64'], 'Cached object');
    assert.deepEqual(envelope.reference, ref, 'Cached archive version differs');
    assert.match(
      envelope.base64,
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
      'Cached bytes are invalid',
    );
    return Buffer.from(envelope.base64, 'base64');
  };
}

export async function resolveArchiveObject(proof, { readObject, candidateId, now, retainThrough }) {
  exactKeys(proof, ['object', 'receipt'], 'Archive proof');
  reference(proof.object);
  reference(proof.receipt);
  assert.notEqual(proof.object.uri, proof.receipt.uri, 'Custody receipt must be a separate object');
  const load = async (ref) => {
    const bytes = await readObject(ref);
    assert.ok(Buffer.isBuffer(bytes), 'Archive reader must return actual bytes');
    assert.equal(sha256Bytes(bytes), ref.sha256, 'Archived bytes do not match SHA256');
    return bytes;
  };
  const [bytes, receiptBytes] = await Promise.all([load(proof.object), load(proof.receipt)]);
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  exactKeys(
    receipt,
    [
      'schemaVersion',
      'candidateId',
      'object',
      'readerIdentity',
      'writerIdentity',
      'verifiedAt',
      'retentionMode',
      'retainUntil',
    ],
    'Archive custody receipt',
  );
  assert.equal(receipt.schemaVersion, 'cotsel.archive-custody-receipt.v1');
  assert.equal(receipt.candidateId, candidateId, 'Archive receipt names another candidate');
  assert.deepEqual(
    receipt.object,
    proof.object,
    'Archive receipt names different bytes or version',
  );
  assert.ok(
    [receipt.readerIdentity, receipt.writerIdentity].every(
      (identity) =>
        typeof identity === 'string' && identity.length > 0 && identity === identity.trim(),
    ) && receipt.readerIdentity.toLowerCase() !== receipt.writerIdentity.toLowerCase(),
    'Archive custody requires an independent reader',
  );
  assert.equal(receipt.retentionMode, 'GOVERNANCE', 'Archive retention mode differs');
  assert.ok(
    utcTimestamp(receipt.verifiedAt, 'Archive verification time') <= now.getTime(),
    'Archive receipt verification time is in the future',
  );
  const retention = utcTimestamp(receipt.retainUntil, 'Archive retention expiry');
  assert.ok(retention > now.getTime(), 'Archive retention expired');
  if (retainThrough !== undefined) {
    assert.ok(retention >= retainThrough, 'Archive retention ends before the compatibility window');
  }
  return bytes;
}
