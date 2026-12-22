/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { ethers } from 'ethers';
import { BuyerSDK } from '../src/modules/buyerSDK';
import { createSignerFromEip1193Provider } from '../src/wallet/eip1193';
import type { Eip1193ProviderLike } from '../src/wallet/eip1193';

const UNIT_CONFIG = {
  rpc: 'http://127.0.0.1:8545',
  chainId: 31337,
  escrowAddress: '0x1000000000000000000000000000000000000001',
  usdcAddress: '0x2000000000000000000000000000000000000002',
};

const CANONICAL_PAYLOAD = {
  supplier: '0x1111111111111111111111111111111111111111',
  totalAmount: 1_000_000n,
  logisticsAmount: 100_000n,
  platformFeesAmount: 50_000n,
  supplierFirstTranche: 400_000n,
  supplierSecondTranche: 450_000n,
  ricardianHash: `0x${'a'.repeat(64)}`,
};

type BuyerSdkContract = BuyerSDK['contract'];
type BuyerContractReader = Pick<BuyerSdkContract, 'getAuthorizationNonce'>;

class FakeEip1193Provider {
  // Synthetic deterministic signer. It never connects to a provider or submits a transaction.
  private readonly wallet = new ethers.Wallet('0x' + '11'.repeat(32));
  readonly address = this.wallet.address;

  constructor(private readonly chainId = '0x7a69') {}
  readonly calls: Array<{ method: string; params?: readonly unknown[] | Record<string, unknown> }> =
    [];

  async request(args: {
    method: string;
    params?: readonly unknown[] | Record<string, unknown>;
  }): Promise<unknown> {
    this.calls.push(args);

    switch (args.method) {
      case 'eth_chainId':
        return this.chainId;
      case 'eth_accounts':
      case 'eth_requestAccounts':
        return [this.address];
      case 'personal_sign': {
        const [message] = args.params as [string, string];
        return this.wallet.signMessage(ethers.getBytes(message));
      }
      case 'eth_signTypedData_v4': {
        const [, json] = args.params as [string, string];
        const payload = JSON.parse(json) as {
          domain: ethers.TypedDataDomain;
          types: Record<string, ethers.TypedDataField[]>;
          message: Record<string, unknown>;
        };
        const { EIP712Domain: _domain, ...types } = payload.types;
        return this.wallet.signTypedData(payload.domain, types, payload.message);
      }
      default:
        throw new Error(`Unhandled EIP-1193 method in test fixture: ${args.method}`);
    }
  }
}

describe('Web3Auth-compatible signer validation', () => {
  afterEach(() => {
    jest.dontMock('@web3auth/modal');
    jest.resetModules();
    jest.restoreAllMocks();
  });

  test('SDK main entrypoint does not load Web3Auth modal during import', async () => {
    jest.doMock('@web3auth/modal', () => {
      throw new Error('Web3Auth modal should only load when web3Wallet.connect() is called');
    });

    const sdk = await import('../src/index');

    expect(sdk.web3Wallet).toBeDefined();
  });

  test('createSignerFromEip1193Provider signs through personal_sign', async () => {
    const provider = new FakeEip1193Provider();
    const signer = await createSignerFromEip1193Provider(provider);

    const address = await signer.getAddress();
    const signature = await signer.signMessage(new TextEncoder().encode('cotsel-web3auth-check'));
    const methods = provider.calls.map((call) => call.method);
    const personalSignCall = provider.calls.find((call) => call.method === 'personal_sign');

    expect(address).toBe(provider.address);
    expect(ethers.verifyMessage(new TextEncoder().encode('cotsel-web3auth-check'), signature)).toBe(
      provider.address,
    );
    expect(methods.filter((method) => method === 'eth_chainId')).toHaveLength(1);
    expect(methods.filter((method) => method === 'eth_accounts')).toHaveLength(2);
    expect(methods.at(-1)).toBe('personal_sign');
    expect(personalSignCall?.params).toEqual([expect.any(String), provider.address.toLowerCase()]);
  });

  test('BuyerSDK.createGaslessTradeAuthorization accepts an EIP-1193 signer', async () => {
    const provider = new FakeEip1193Provider();
    const buyerSigner = await createSignerFromEip1193Provider(provider);
    const buyerSdk = new BuyerSDK(UNIT_CONFIG);

    (buyerSdk as unknown as { contract: BuyerContractReader }).contract = {
      getAuthorizationNonce: jest.fn().mockResolvedValue(7n),
    } as unknown as BuyerContractReader;

    const result = await buyerSdk.createGaslessTradeAuthorization(CANONICAL_PAYLOAD, buyerSigner);
    const methods = provider.calls.map((call) => call.method);
    const typedDataCall = provider.calls.find((call) => call.method === 'eth_signTypedData_v4');

    expect(result).toMatchObject({
      buyer: provider.address,
      supplier: CANONICAL_PAYLOAD.supplier,
      totalAmount: CANONICAL_PAYLOAD.totalAmount,
      nonce: 7n,
      signature: expect.stringMatching(/^0x[0-9a-f]{130}$/),
    });
    expect(methods.filter((method) => method === 'eth_chainId')).toHaveLength(2);
    expect(methods.filter((method) => method === 'eth_accounts')).toHaveLength(2);
    expect(methods).toContain('eth_signTypedData_v4');
    expect(typedDataCall?.params).toEqual([provider.address.toLowerCase(), expect.any(String)]);
    const [, json] = typedDataCall?.params as [string, string];
    const typed = JSON.parse(json);
    expect(typed.primaryType).toBe('CreateTradeAuthorization');
    expect(typed.domain).toMatchObject({
      name: 'AgroasysEscrow',
      version: '1',
      chainId: '0x7a69',
      verifyingContract: UNIT_CONFIG.escrowAddress,
    });
    const { EIP712Domain: _domain, ...types } = typed.types;
    expect(ethers.verifyTypedData(typed.domain, types, typed.message, result.signature)).toBe(
      provider.address,
    );
    expect(
      ethers.verifyTypedData(
        typed.domain,
        types,
        { ...typed.message, totalAmount: '1' },
        result.signature,
      ),
    ).not.toBe(provider.address);
  });

  test('USDC authorization uses its token domain and escrow recipient', async () => {
    const provider = new FakeEip1193Provider();
    const signer = await createSignerFromEip1193Provider(provider);
    const sdk = new BuyerSDK(UNIT_CONFIG);
    const authorization = await sdk.createUsdcReceiveAuthorization(1_000_000n, signer, {
      validAfter: 0,
      validBefore: 1_900_000_000,
      nonce: '0x' + '22'.repeat(32),
    });
    const call = provider.calls.find((entry) => entry.method === 'eth_signTypedData_v4');
    const [, json] = call?.params as [string, string];
    const typed = JSON.parse(json);
    const { EIP712Domain: _domain, ...types } = typed.types;
    expect(typed.primaryType).toBe('ReceiveWithAuthorization');
    expect(typed.domain).toMatchObject({
      name: 'USD Coin',
      version: '2',
      chainId: '0x7a69',
      verifyingContract: UNIT_CONFIG.usdcAddress,
    });
    expect(typed.message.to).toBe(UNIT_CONFIG.escrowAddress);
    expect(
      ethers.verifyTypedData(typed.domain, types, typed.message, authorization.signature),
    ).toBe(provider.address);
    expect(
      ethers.Signature.from({ v: authorization.v, r: authorization.r, s: authorization.s })
        .serialized,
    ).toBe(authorization.signature);
  });

  test('rejects a wallet on the wrong network before requesting a signature', async () => {
    const provider = new FakeEip1193Provider('0x2105');
    const signer = await createSignerFromEip1193Provider(provider);
    const sdk = new BuyerSDK(UNIT_CONFIG);
    await expect(sdk.createGaslessTradeAuthorization(CANONICAL_PAYLOAD, signer)).rejects.toThrow(
      /wrong network/,
    );
    expect(provider.calls.some((entry) => entry.method === 'eth_signTypedData_v4')).toBe(false);
  });

  test('createSignerFromEip1193Provider rejects providers without request support', async () => {
    const invalidProvider = {} as unknown as Eip1193ProviderLike;
    await expect(createSignerFromEip1193Provider(invalidProvider)).rejects.toThrow(
      'EIP-1193 provider must expose a request(...) function',
    );
  });
});
