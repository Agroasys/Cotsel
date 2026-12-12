import { KmsEvmSigner } from '@agroasys/sdk';
import { SigningKey, Wallet, getBytes, hexlify, type Provider } from 'ethers';
import {
  createAwsKmsOracleSigner as createSigner,
  type OracleKmsSignerOptions,
} from './aws-kms-signer';
import { serializeOracleSigningTransaction } from './managed-signer';

// These tests isolate signature comparison and audit; policy and durable claims have dedicated suites.
function createAwsKmsOracleSigner(
  options: OracleKmsSignerOptions,
  provider: Provider,
  client: Parameters<typeof createSigner>[2],
) {
  return createSigner(
    {
      transactionAuthority: {
        prepare: async (tx, address) => ({
          requestId: 'fixture-request',
          signerAddress: address,
          ...serializeOracleSigningTransaction(tx),
        }),
      },
      ...options,
    },
    provider,
    client,
  );
}

const wallet = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const transaction = {
  chainId: 84532,
  type: 2,
  nonce: 3,
  to: '0x1111111111111111111111111111111111111111',
  value: 0,
  data: '0x1234',
  gasLimit: 100000,
  maxFeePerGas: 2_000_000_000,
  maxPriorityFeePerGas: 1_000_000_000,
};
function client() {
  return {
    getPublicKey: jest.fn(async () =>
      getBytes(
        `0x3056301006072a8648ce3d020106052b8104000a034200${SigningKey.computePublicKey(wallet.privateKey, false).slice(2)}`,
      ),
    ),
    signDigest: jest.fn(async (_keyId: string, digest: Uint8Array) => {
      const signature = wallet.signingKey.sign(hexlify(digest));
      const integer = (value: string) => {
        let bytes = getBytes(value);
        while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.slice(1);
        if (bytes[0] & 0x80) bytes = Uint8Array.from([0, ...bytes]);
        return [2, bytes.length, ...bytes];
      };
      const integers = [...integer(signature.r), ...integer(signature.s)];
      return Uint8Array.from([0x30, integers.length, ...integers]);
    }),
  };
}
function provider() {
  return {
    getNetwork: async () => ({ chainId: 84532n }),
    broadcastTransaction: jest.fn(async () => ({ hash: 'broadcast-fixture' })),
  };
}
describe('Oracle direct KMS audit before broadcast', () => {
  afterEach(() => jest.restoreAllMocks());
  test('rejects an unapproved command before KMS or broadcast', async () => {
    const kms = client();
    const rpc = provider();
    const options = {
      keyId: 'fixture',
      expectedAddress: wallet.address,
      recordValidationEvidence: jest.fn(async () => {}),
      transactionAuthority: {
        prepare: async () => {
          throw new Error('fixture policy refused');
        },
      },
    };
    const signer = createAwsKmsOracleSigner(options, rpc as unknown as Provider, kms);
    await expect(signer.sendTransaction(transaction)).rejects.toThrow('fixture policy refused');
    expect(kms.signDigest).not.toHaveBeenCalled();
    expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
  });
  test('refuses direct custody without a durable validation recorder', () => {
    expect(() =>
      createAwsKmsOracleSigner(
        { keyId: 'fixture', expectedAddress: wallet.address },
        provider() as unknown as Provider,
        client(),
      ),
    ).toThrow(/audit|record/i);
  });
  test('commits the verified transaction identity before broadcast', async () => {
    const rpc = provider();
    const recordValidationEvidence = jest.fn(async () => {
      expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
    });
    const options = { keyId: 'fixture', expectedAddress: wallet.address, recordValidationEvidence };
    const signer = createAwsKmsOracleSigner(options, rpc as unknown as Provider, client());
    await signer.sendTransaction(transaction);
    expect(recordValidationEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'accepted',
        signerAddress: wallet.address,
        nonce: 3,
        signedTransactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      }),
    );
    expect(rpc.broadcastTransaction).toHaveBeenCalledTimes(1);
  });
  test('an audit persistence failure prevents broadcast', async () => {
    const rpc = provider();
    const options = {
      keyId: 'fixture',
      expectedAddress: wallet.address,
      recordValidationEvidence: async () => {
        throw new Error('fixture persistence failure');
      },
    };
    const signer = createAwsKmsOracleSigner(options, rpc as unknown as Provider, client());
    await expect(
      signer.connect(rpc as unknown as Provider).sendTransaction(transaction),
    ).rejects.toThrow('fixture persistence failure');
    expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
  });
  test.each([
    'to',
    'chainId',
    'nonce',
    'value',
    'data',
    'gasLimit',
    'maxFeePerGas',
    'maxPriorityFeePerGas',
  ] as const)('rejects an independently altered %s before broadcast', async (field) => {
    const changed = {
      ...transaction,
      [field]:
        field === 'to'
          ? wallet.address
          : field === 'data'
            ? '0x5678'
            : Number(transaction[field]) + 1,
    };
    jest
      .spyOn(KmsEvmSigner.prototype, 'signTransaction')
      .mockResolvedValue(await wallet.signTransaction(changed));
    const rpc = provider();
    const recordValidationEvidence = jest.fn(async () => {});
    const options = { keyId: 'fixture', expectedAddress: wallet.address, recordValidationEvidence };
    const signer = createAwsKmsOracleSigner(options, rpc as unknown as Provider, client());
    await expect(signer.sendTransaction(transaction)).rejects.toThrow();
    expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
    expect(recordValidationEvidence).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'rejected' }),
    );
  });
  test.each([
    [
      'type',
      {
        ...transaction,
        type: 0,
        maxFeePerGas: undefined,
        maxPriorityFeePerGas: undefined,
        gasPrice: 1,
      },
    ],
    [
      'gasPrice',
      {
        ...transaction,
        type: 0,
        maxFeePerGas: undefined,
        maxPriorityFeePerGas: undefined,
        gasPrice: 2,
      },
    ],
    ['accessList', { ...transaction, accessList: [{ address: wallet.address, storageKeys: [] }] }],
  ])('rejects altered %s on the complete send path', async (field, changed) => {
    jest
      .spyOn(KmsEvmSigner.prototype, 'signTransaction')
      .mockResolvedValue(await wallet.signTransaction(changed));
    const rpc = provider();
    const options = {
      keyId: 'fixture',
      expectedAddress: wallet.address,
      recordValidationEvidence: jest.fn(async () => {}),
    };
    const signer = createAwsKmsOracleSigner(options, rpc as unknown as Provider, client());
    const approved =
      field === 'gasPrice'
        ? {
            ...transaction,
            type: 0,
            maxFeePerGas: undefined,
            maxPriorityFeePerGas: undefined,
            gasPrice: 1,
          }
        : transaction;
    await expect(signer.sendTransaction(approved)).rejects.toThrow();
    expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
  });
  test.each(['0xdeadbeef', 'wrong-signer'])(
    'rejects %s without reaching broadcast',
    async (response) => {
      const signed =
        response === 'wrong-signer'
          ? await Wallet.createRandom().signTransaction(transaction)
          : response;
      jest.spyOn(KmsEvmSigner.prototype, 'signTransaction').mockResolvedValue(signed);
      const rpc = provider();
      const options = {
        keyId: 'fixture',
        expectedAddress: wallet.address,
        recordValidationEvidence: jest.fn(async () => {}),
      };
      const signer = createAwsKmsOracleSigner(options, rpc as unknown as Provider, client());
      await expect(signer.sendTransaction(transaction)).rejects.toThrow();
      expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
    },
  );
  test.each(['denied', 'malformed'] as const)(
    'a %s KMS result cannot reach broadcast',
    async (outcome) => {
      const kms = client();
      if (outcome === 'denied') kms.signDigest.mockRejectedValue(new Error('fixture denied'));
      else kms.signDigest.mockResolvedValue(Uint8Array.of(0x30, 0));
      const rpc = provider();
      const options = {
        keyId: 'fixture',
        expectedAddress: wallet.address,
        recordValidationEvidence: jest.fn(async () => {}),
      };
      await expect(
        createAwsKmsOracleSigner(options, rpc as unknown as Provider, kms).sendTransaction(
          transaction,
        ),
      ).rejects.toThrow();
      expect(rpc.broadcastTransaction).not.toHaveBeenCalled();
      expect(kms.signDigest).toHaveBeenCalledTimes(1);
    },
  );
});
