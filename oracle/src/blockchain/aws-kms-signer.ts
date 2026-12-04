import {
  GetPublicKeyCommand,
  KMSClient,
  KeySpec,
  KeyUsageType,
  MessageType,
  SignCommand,
  SigningAlgorithmSpec,
} from '@aws-sdk/client-kms';
import {
  evmAddressFromKmsPublicKey,
  KmsEvmSigner,
  signatureFromKmsDer,
  type KmsSigningClient,
  type ManagedSignerValidationAuditRecord,
  ManagedSignerValidationError,
  buildManagedSignerIntentHash,
  validateManagedSignerTransaction,
} from '@agroasys/sdk';
import { randomUUID } from 'node:crypto';
import { getAddress, getBytes, hashMessage, type Provider, type TransactionRequest } from 'ethers';
import type { OracleTransactionAuthority } from './oracle-signing-policy';

function requiredBytes(value: Uint8Array | undefined, operation: string): Uint8Array {
  if (!value?.length) {
    throw new Error(`AWS KMS ${operation} returned no bytes`);
  }
  return value;
}

export function createAwsKmsSigningClient(
  kms = new KMSClient({ maxAttempts: 1 }),
): KmsSigningClient {
  const client: KmsSigningClient = {
    async getPublicKey(keyId) {
      const result = await kms.send(new GetPublicKeyCommand({ KeyId: keyId }));
      if (
        result.KeySpec !== KeySpec.ECC_SECG_P256K1 ||
        result.KeyUsage !== KeyUsageType.SIGN_VERIFY
      ) {
        throw new Error('Oracle KMS key must be ECC_SECG_P256K1 with SIGN_VERIFY usage');
      }
      return requiredBytes(result.PublicKey, 'GetPublicKey');
    },
    async signDigest(keyId, digest) {
      const result = await kms.send(
        new SignCommand({
          KeyId: keyId,
          Message: digest,
          MessageType: MessageType.DIGEST,
          SigningAlgorithm: SigningAlgorithmSpec.ECDSA_SHA_256,
        }),
      );
      return requiredBytes(result.Signature, 'Sign');
    },
  };

  return client;
}

export interface OracleKmsSignerOptions {
  keyId: string;
  expectedAddress: string;
  recordValidationEvidence?: (record: ManagedSignerValidationAuditRecord) => Promise<void> | void;
  transactionAuthority?: OracleTransactionAuthority;
}

export function createAwsKmsOracleSigner(
  options: OracleKmsSignerOptions,
  provider: Provider,
  client: KmsSigningClient = createAwsKmsSigningClient(),
): KmsEvmSigner {
  if (typeof options.recordValidationEvidence !== 'function') {
    throw new Error('Direct Oracle KMS custody requires a durable validation audit recorder');
  }
  if (!options.transactionAuthority)
    throw new Error('Oracle KMS custody requires a command signing authority');
  return new AuditedKmsOracleSigner(client, options, provider);
}

class AuditedKmsOracleSigner extends KmsEvmSigner {
  constructor(
    private readonly signingClient: KmsSigningClient,
    private readonly custodyOptions: OracleKmsSignerOptions,
    provider: Provider,
  ) {
    super(signingClient, custodyOptions, provider);
  }

  connect(provider: Provider): KmsEvmSigner {
    return createAwsKmsOracleSigner(this.custodyOptions, provider, this.signingClient);
  }

  async signTransaction(transaction: TransactionRequest): Promise<string> {
    const intent = await this.custodyOptions.transactionAuthority!.prepare(
      transaction,
      await this.getAddress(),
    );
    // Validate the complete populated intent before the only KMS attempt.
    buildManagedSignerIntentHash(intent);
    const signed = await super.signTransaction(transaction);
    try {
      const evidence = validateManagedSignerTransaction(signed, intent);
      // AbstractSigner cannot broadcast until this method returns the signed bytes.
      await this.custodyOptions.recordValidationEvidence!({ ...evidence, outcome: 'accepted' });
    } catch (error) {
      if (error instanceof ManagedSignerValidationError) {
        await this.custodyOptions.recordValidationEvidence!({
          requestId: error.requestId,
          intentHash: error.intentHash,
          signedTransactionHash: error.signedTransactionHash,
          signerAddress: intent.signerAddress,
          nonce: intent.nonce,
          transactionType: intent.type,
          outcome: 'rejected',
          failureReason: error.reason,
        });
      }
      throw error;
    }
    return signed;
  }
}

/**
 * Readiness probe: reads the key from KMS now (the signer caches its address after startup) and
 * verifies signing permission with a fresh domain-separated challenge. No transaction is created.
 */
export function createAwsKmsOracleKeyProbe(
  options: { keyId: string; expectedAddress: string },
  client: KmsSigningClient,
): () => Promise<void> {
  const expectedAddress = getAddress(options.expectedAddress);
  return async () => {
    const address = evmAddressFromKmsPublicKey(await client.getPublicKey(options.keyId));
    if (address !== expectedAddress) {
      throw new Error('Oracle KMS key no longer matches the reviewed signer address');
    }
    const digest = hashMessage(`Cotsel oracle readiness v1:${expectedAddress}:${randomUUID()}`);
    const signature = await client.signDigest(options.keyId, getBytes(digest));
    signatureFromKmsDer(digest, signature, expectedAddress);
  };
}
