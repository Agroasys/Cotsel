import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  ContractFactory,
  id,
  JsonRpcProvider,
  keccak256,
  NonceManager,
  Wallet,
  type BaseContract,
} from 'ethers';
import {
  AgroasysEscrow__factory,
  buildOrderFundingTypedDataV2,
  encodeOrderEnrollmentV2,
  encodeOrderFundingV2,
  hashOrderSettlementPolicyV2,
  OrderEscrowV2__factory,
  parseOrderFundingRequestV2,
  verifyOrderFundingReceiptV2,
  type OrderEscrowV2,
  type OrderFundingBindingV2,
  type OrderFundingRequestV2,
  type OrderSettlementPolicyV2,
} from '@agroasys/sdk';

const DAY = 86_400n;
const CHAIN_ID = 31_337;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const defaultTerms = () => ({
  ricardianHash: id('signed fixture'),
  total: 112_500_000n,
  logisticsFee: 8_000_000n,
  platformFees: 5_000_000n,
  firstTranche: 59_500_000n,
  finalTranche: 40_000_000n,
});

/** A disposable local chain with the real contracts. Every key and amount is synthetic. */
export class OrderChain {
  readonly provider: JsonRpcProvider;
  readonly oracle: Wallet;
  readonly buyer: Wallet;
  readonly supplier: Wallet;
  readonly admins: Wallet[];
  readonly relayerWallet: Wallet;
  private readonly relayer: NonceManager;
  private orders = 0;
  escrow!: OrderEscrowV2;
  escrowAddress!: string;
  tokenAddress!: string;
  codehash!: string;
  token!: BaseContract;

  private constructor(
    private readonly node: ChildProcess,
    readonly port: number,
  ) {
    this.provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, CHAIN_ID, {
      staticNetwork: true,
      cacheTimeout: -1,
      batchMaxCount: 1,
    });
    this.provider.pollingInterval = 20;
    // Synthetic keys, derived from public text.
    const wallet = (name: string) => new Wallet(id(`local order chain ${name}`), this.provider);
    this.oracle = wallet('oracle');
    this.buyer = wallet('buyer');
    this.supplier = wallet('supplier');
    this.admins = ['one', 'two', 'three'].map((name) => wallet(`admin ${name}`));
    this.relayerWallet = wallet('relayer');
    this.relayer = new NonceManager(this.relayerWallet);
  }

  static async start(): Promise<OrderChain> {
    const port = await freePort();
    const node = spawn(
      'anvil',
      [
        ...['--port', String(port), '--chain-id', String(CHAIN_ID), '--silent', '--accounts', '1'],
        // Two blocks make a block final, so the node never has to answer about a state it has dropped.
        ...['--slots-in-an-epoch', '1'],
      ],
      { stdio: 'ignore' },
    );
    const chain = new OrderChain(node, port);
    for (let attempt = 0; ; attempt += 1) {
      try {
        await chain.provider.send('eth_chainId', []);
        break;
      } catch (error) {
        if (attempt > 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    await chain.deploy();
    return chain;
  }

  async stop(): Promise<void> {
    this.provider.destroy();
    this.node.kill();
  }

  get deployment() {
    return {
      chainId: CHAIN_ID,
      escrowAddress: this.escrowAddress,
      tokenAddress: this.tokenAddress,
      codehash: this.codehash,
    };
  }

  private async deploy(): Promise<void> {
    const relayer = await this.relayer.getAddress();
    for (const address of [relayer, this.oracle.address, this.buyer.address])
      await this.provider.send('anvil_setBalance', [address, '0x56BC75E2D63100000']);
    const { abi, bytecode } = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../../../contracts/artifacts/src/MockUSDC.sol/MockUSDC.json'),
        'utf8',
      ),
    ) as { abi: []; bytecode: string };
    this.token = await new ContractFactory(abi, bytecode, this.relayer).deploy();
    this.tokenAddress = await this.token.getAddress();
    const recovery = {
      maxEvidenceAge: 3_600n,
      maxCertificateLifetime: 600n,
      verificationPolicyDigest: id('local review only'),
    };
    for (const admin of this.admins)
      await this.provider.send('anvil_setBalance', [admin.address, '0x56BC75E2D63100000']);
    const governance = await new AgroasysEscrow__factory(this.relayer).deploy(
      this.tokenAddress,
      this.oracle.address,
      new Wallet(id('treasury')).address,
      relayer,
      this.admins.map(({ address }) => address),
      2n,
      recovery,
    );
    this.escrow = await new OrderEscrowV2__factory(this.relayer).deploy(
      this.tokenAddress,
      id('synthetic marketplace'),
      await governance.getAddress(),
      3_600n,
      {
        maxFundingLeadSeconds: 10n * DAY,
        maxTradeSeconds: 90n * DAY,
        minInspectionSeconds: DAY,
        maxInspectionSeconds: 7n * DAY,
        maxCureSeconds: 10n * DAY,
        permitsDeemedAcceptance: true,
        permitsOriginRefund: true,
      },
      recovery,
    );
    await this.escrow.waitForDeployment();
    this.escrowAddress = await this.escrow.getAddress();
    this.codehash = keccak256(await this.provider.getCode(this.escrowAddress));
  }

  async now(): Promise<number> {
    return (await this.provider.getBlock('latest'))!.timestamp;
  }

  /** The local node reports a block as finalized once two blocks follow it. */
  async finalize(): Promise<void> {
    await this.provider.send('anvil_mine', ['0x3']);
  }

  /** Moves the local clock forward and mines one block. */
  async advance(seconds: number): Promise<void> {
    await this.provider.send('evm_increaseTime', [seconds]);
    await this.provider.send('evm_mine', []);
  }

  oracleTransactions(): Promise<number> {
    return this.provider.getTransactionCount(this.oracle.address);
  }

  /** Two administrators change who receives the fees. The timelock moves the local clock by a day. */
  async rotatePayoutReceiver(receiver: string): Promise<void> {
    const governance = AgroasysEscrow__factory.connect(
      await this.escrow.governanceSource(),
      this.provider,
    );
    const [proposer, approver] = this.admins.map((admin) => governance.connect(admin));
    const proposal = await governance.treasuryPayoutAddressUpdateCounter();
    await (await proposer!.proposeTreasuryPayoutAddressUpdate(receiver)).wait();
    await (await approver!.approveTreasuryPayoutAddressUpdate(proposal)).wait();
    await this.advance(86_400);
    await (await proposer!.executeTreasuryPayoutAddressUpdate(proposal)).wait();
  }

  /** What both companies signed for one new order, not yet sent to the chain. */
  async signedRequest(
    signed: Partial<OrderSettlementPolicyV2> = {},
    terms: Partial<ReturnType<typeof defaultTerms>> & { orderId?: string } = {},
  ): Promise<OrderFundingRequestV2> {
    const now = BigInt(await this.now());
    const policy: OrderSettlementPolicyV2 = {
      fundingExpiresAt: now + 4n * DAY,
      originHandoverBy: now + 7n * DAY,
      dispatchBy: now + 9n * DAY,
      deliveryBy: now + 49n * DAY,
      longStopAt: now + 63n * DAY,
      minimumNetGrams: 2_000_000_000n,
      maximumNetGrams: 2_000_000_000n,
      inspectionSeconds: 3n * DAY,
      cureSeconds: 5n * DAY,
      allowsDeemedAcceptance: true,
      reinspectionSeconds: 2n * DAY,
      allowsOriginRefund: true,
      feesKeptBeforeOrigin: 0n,
      originEvidenceHash: id('origin requirements'),
      destinationEvidenceHash: id('destination requirements'),
      ...signed,
    };
    const agreement = {
      revision: 1n,
      buyer: this.buyer.address,
      supplier: this.supplier.address,
      policyHash: hashOrderSettlementPolicyV2(policy),
      ...defaultTerms(),
      ...terms,
      orderId: terms.orderId ?? id(`order ${(this.orders += 1)}`),
    };
    const { domain, types, value } = buildOrderFundingTypedDataV2(
      {
        chainId: BigInt(CHAIN_ID),
        escrow: this.escrowAddress,
        asset: this.tokenAddress,
        marketplaceNamespace: id('synthetic marketplace'),
      },
      agreement,
    );
    const transfer = {
      validAfter: now - 1n,
      validBefore: now + 4n * DAY,
      nonce: await this.escrow.fundingDigest(agreement),
    };
    const transferSignature = await this.buyer.signTypedData(
      {
        name: 'Mock USDC',
        version: '2',
        chainId: CHAIN_ID,
        verifyingContract: this.tokenAddress,
      },
      {
        ReceiveWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      },
      { from: this.buyer.address, to: this.escrowAddress, value: agreement.total, ...transfer },
    );
    this.relayer.reset();
    await (await this.token.getFunction('mint')(this.buyer.address, agreement.total)).wait();
    return parseOrderFundingRequestV2({
      version: 'agroasys.order-funding-request.v2',
      chainId: String(CHAIN_ID),
      escrowAddress: this.escrowAddress,
      tokenAddress: this.tokenAddress,
      marketplaceNamespace: id('synthetic marketplace'),
      orderId: agreement.orderId,
      revision: '1',
      ricardianHash: agreement.ricardianHash,
      buyerAddress: agreement.buyer,
      supplierAddress: agreement.supplier,
      totalAmount: String(agreement.total),
      logisticsAmount: String(agreement.logisticsFee),
      platformFeesAmount: String(agreement.platformFees),
      firstTranche: String(agreement.firstTranche),
      finalTranche: String(agreement.finalTranche),
      transferValidAfter: String(transfer.validAfter),
      transferValidBefore: String(transfer.validBefore),
      transferSignature,
      buyerSignature: await this.buyer.signTypedData(domain, types, value),
      supplierSignature: await this.supplier.signTypedData(domain, types, value),
      policy: Object.fromEntries(
        Object.entries(policy).map(([key, given]) => [
          key,
          typeof given === 'bigint' ? String(given) : given,
        ]),
      ),
    });
  }

  /** Funds one order through the real signatures and returns its complete binding. */
  async fund(
    signed: Partial<OrderSettlementPolicyV2> = {},
    terms: Parameters<OrderChain['signedRequest']>[1] = {},
  ): Promise<OrderFundingBindingV2> {
    const request = await this.signedRequest(signed, terms);
    const approvedUntil = BigInt(await this.now()) + 900n;
    const send = async (data: string) => {
      const sent = await this.relayer.sendTransaction({ to: this.escrowAddress, data });
      return (await sent.wait())!;
    };
    await send(encodeOrderEnrollmentV2(request, approvedUntil));
    const receipt = await send(encodeOrderFundingV2(request));
    const transaction = (await this.provider.getTransaction(receipt.hash))!;
    return verifyOrderFundingReceiptV2(request, transaction, receipt)!;
  }
}
