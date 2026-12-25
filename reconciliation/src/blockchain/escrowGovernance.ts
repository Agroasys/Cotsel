import {
  AgroasysEscrow__factory,
  createManagedRpcProvider,
  resolveRecoveryRegistry,
} from '@agroasys/sdk';
import {
  ethers,
  type AbstractProvider,
  type Block,
  type Log,
  type TransactionReceipt,
} from 'ethers';
import { config } from '../config';
import { GovernedApprovalError } from '../core/governedApproval';
import type {
  ApprovalLog,
  GovernedUnpauseFacts,
  OnchainUnpauseProposal,
  UnpauseLog,
} from '../core/governedApproval';

const legacyProposalOutputs =
  'uint8 scope, uint256 tradeId, bytes32 incidentRef, uint256 approvalCount, bool executed, uint256 createdAt, address proposer, uint256 epoch';
const legacyRecovery = new ethers.Interface([
  'function approveUnpause()',
  'function approveUnpause(uint256 expectedProposalNonce)',
  `function unpauseProposal() view returns (${legacyProposalOutputs})`,
  'function hasActiveUnpauseProposal() view returns (bool)',
]);
const nonceRecovery = new ethers.Interface([
  `function unpauseProposal() view returns (${legacyProposalOutputs}, uint256 proposalNonce)`,
]);

/**
 * The escrow's control-plane read surface: the scoped pause, and the governance
 * decision that lifts it.
 *
 * Kept apart from `OnchainClient`, which is the coverage comparison's read
 * surface. These reads answer "is this trade contained on chain, and who said
 * it may resume" — a different question from "what does the chain say this
 * trade is", and one that needs the contract's own logs rather than trade
 * state.
 */
export class EscrowGovernanceReader {
  private readonly provider: AbstractProvider;
  private readonly contract: ReturnType<typeof AgroasysEscrow__factory.connect>;
  private readonly escrowInterface = AgroasysEscrow__factory.createInterface();

  constructor() {
    this.provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
      chainId: config.chainId,
      quorum: config.rpcQuorum,
      stallTimeoutMs: config.rpcStallTimeoutMs,
    });
    this.contract = AgroasysEscrow__factory.connect(config.escrowAddress, this.provider);
  }

  /**
   * Whether the escrow's own scoped pause is applied to this trade.
   *
   * Read at the run's boundary block rather than the head, so the answer sits
   * at the same height as everything else the run concluded and cannot be
   * changed underneath it by a re-org.
   */
  async isTradePaused(tradeId: string, blockTag: number): Promise<boolean> {
    return this.contract.tradePaused(BigInt(tradeId), { blockTag });
  }

  /** Gather the canonical receipt and the proposal active when the recovery executed. */
  async readGovernedUnpause(txHash: string): Promise<GovernedUnpauseFacts> {
    const network = await this.provider.getNetwork();
    const chainId = Number(network.chainId);
    if (chainId !== config.chainId) {
      throw new GovernedApprovalError(
        `Connected to chain ${chainId} but this deployment settles on ${config.chainId}; refusing ` +
          'to read an approval from the wrong chain',
      );
    }

    const receipt = await this.provider.getTransactionReceipt(txHash);
    if (!receipt) {
      return {
        txHash,
        chainId,
        escrowAddress: config.escrowAddress,
        receiptStatus: null,
        blockNumber: 0,
        blockHash: '',
        blockTimestamp: 0,
        finalityBlockNumber: 0,
        unpausedLogs: [],
        approvalLogs: [],
        proposal: null,
      };
    }

    const [block, finalityBlock] = await Promise.all([
      this.provider.getBlock(receipt.blockNumber),
      this.provider.getBlock(config.coverageBoundary),
    ]);

    if (!block) {
      throw new GovernedApprovalError(
        `Block ${receipt.blockNumber} carrying ${txHash} could not be read back`,
      );
    }
    if (
      receipt.hash.toLowerCase() !== txHash.toLowerCase() ||
      block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    ) {
      throw new GovernedApprovalError(
        `Receipt ${txHash} no longer belongs to the canonical block at ${receipt.blockNumber}`,
      );
    }

    const unpausedLogs: UnpauseLog[] = [];
    const approvalLogs: ApprovalLog[] = [];

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== config.escrowAddress.toLowerCase()) continue;
      const parsed = this.parse(log);
      if (!parsed) {
        continue;
      }

      if (parsed.name === 'TradeUnpaused') {
        unpausedLogs.push({
          address: log.address,
          tradeId: (parsed.args.tradeId as bigint).toString(),
          logIndex: log.index,
        });
      } else if (parsed.name === 'UnpauseApproved') {
        approvalLogs.push({
          address: log.address,
          approver: ethers.getAddress(parsed.args.approver as string),
          approvalCount: Number(parsed.args.approvalCount as bigint),
          requiredApprovals: Number(parsed.args.requiredApprovals as bigint),
          logIndex: log.index,
        });
      }
    }

    if (unpausedLogs.length > 1) {
      throw new GovernedApprovalError('The receipt contains multiple trade recoveries');
    }
    const [unpaused] = unpausedLogs;
    const proposal =
      unpaused && receipt.status === 1 && block.number <= (finalityBlock?.number ?? 0)
        ? await this.readExecutingProposal(receipt, block, unpaused.logIndex)
        : null;

    return {
      txHash,
      chainId,
      escrowAddress: config.escrowAddress,
      receiptStatus: receipt.status ?? null,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      blockTimestamp: block.timestamp,
      finalityBlockNumber: finalityBlock?.number ?? 0,
      unpausedLogs,
      approvalLogs,
      proposal,
    };
  }

  private async readExecutingProposal(
    receipt: TransactionReceipt,
    block: Block,
    unpauseIndex: number,
  ): Promise<OnchainUnpauseProposal> {
    const tx = await this.provider.getTransaction(receipt.hash);
    if (
      !tx ||
      tx.hash !== receipt.hash ||
      tx.blockHash !== receipt.blockHash ||
      tx.chainId !== BigInt(config.chainId)
    ) {
      throw new GovernedApprovalError(
        'Cannot identify the recovery transaction in its canonical block',
      );
    }

    const escrow = config.escrowAddress.toLowerCase();
    const selectors = ['approveUnpause()', 'approveUnpause(uint256)'] as const;
    const legacyMethod = selectors.find((method) =>
      tx.data.startsWith(legacyRecovery.getFunction(method)!.selector),
    );
    if (tx.to?.toLowerCase() === escrow && legacyMethod) {
      const args = legacyRecovery.decodeFunctionData(legacyMethod, tx.data);
      if (tx.data !== legacyRecovery.encodeFunctionData(legacyMethod, args)) {
        throw new GovernedApprovalError('Legacy approval calldata is not canonical');
      }
      const expectedNonce = args.length ? (args[0] as bigint) : undefined;
      return this.readLegacyExecutingProposal(receipt, block, unpauseIndex, expectedNonce);
    }

    const registry = await resolveRecoveryRegistry(this.contract);
    const boundEvent = this.escrowInterface.getEvent('UnpauseProposalBound');
    const bindings = await this.provider.getLogs({
      address: config.escrowAddress,
      blockHash: receipt.blockHash,
      topics: [boundEvent.topicHash],
    });
    const direct = tx.to?.toLowerCase() === (await registry.getAddress()).toLowerCase();
    const directApproval = direct ? registry.interface.parseTransaction({ data: tx.data }) : null;
    if (direct && directApproval?.name !== 'approveUnpause') {
      throw new GovernedApprovalError('Registry transaction does not execute a bound approval');
    }
    const expectedNonce: bigint | undefined = directApproval?.args[0];

    // The slot may be overwritten later in the execution block. Read the
    // nearest earlier proposal binding, or read the snapshot before the block.
    const binding = bindings
      .filter((entry) => entry.index < unpauseIndex)
      .sort((first, second) => second.index - first.index)[0];
    if (binding) return this.readSameBlockProposal(binding, receipt, block, expectedNonce);

    const [parent, snapshot] = await Promise.all([
      this.provider.getBlock(block.number - 1),
      registry.recoverySnapshot({ blockTag: block.number - 1 }),
    ]);
    const [proposal, active, hash] = snapshot;
    if (
      parent?.hash !== block.parentHash ||
      !active ||
      proposal.executed ||
      (directApproval &&
        (proposal.proposalNonce !== expectedNonce || hash !== directApproval.args[1]))
    ) {
      throw new GovernedApprovalError(
        'Active proposal before the recovery block cannot be verified',
      );
    }
    return {
      scope: Number(proposal.scope),
      tradeId: proposal.tradeId.toString(),
      incidentRef: proposal.incidentRef,
      createdAt: Number(proposal.createdAt),
      executed: true,
    };
  }

  private async readLegacyExecutingProposal(
    receipt: TransactionReceipt,
    block: Block,
    unpauseIndex: number,
    expectedNonce: bigint | undefined,
  ): Promise<OnchainUnpauseProposal> {
    const address = config.escrowAddress.toLowerCase();
    const proposedEvent = this.escrowInterface.getEvent('UnpauseProposed');
    const proposals = await this.provider.getLogs({
      address,
      blockHash: receipt.blockHash,
      topics: [proposedEvent.topicHash],
    });
    const latest = proposals
      .filter((log) => log.index < unpauseIndex)
      .sort((first, second) => second.index - first.index)[0];
    if (latest) {
      const source = await this.provider.getTransactionReceipt(latest.transactionHash);
      const logs = source?.logs ?? [];
      const proposed = logs.find(
        (log) => log.index === latest.index && log.address.toLowerCase() === address,
      );
      const decoded = proposed && this.parse(proposed);
      const binding = logs.find(
        (log) => log.index === latest.index + 1 && log.address.toLowerCase() === address,
      );
      const bound = binding && this.parse(binding);
      if (
        source?.status !== 1 ||
        source.hash !== latest.transactionHash ||
        source.blockHash !== receipt.blockHash ||
        decoded?.name !== 'UnpauseProposed' ||
        (expectedNonce !== undefined &&
          (bound?.name !== 'UnpauseProposalBound' ||
            bound.args.proposalNonce !== expectedNonce ||
            bound.args.incidentRef !== decoded.args.incidentRef))
      )
        throw new GovernedApprovalError('Legacy proposal in the recovery block cannot be verified');
      return {
        scope: Number(decoded.args.scope),
        tradeId: (decoded.args.tradeId as bigint).toString(),
        incidentRef: decoded.args.incidentRef,
        createdAt: block.timestamp,
        executed: true,
        legacyApprovalOrder: true,
      };
    }

    const blockTag = block.number - 1;
    const [parent, encoded, activeEncoded] = await Promise.all([
      this.provider.getBlock(blockTag),
      this.provider.call({
        to: address,
        data: legacyRecovery.encodeFunctionData('unpauseProposal'),
        blockTag,
      }),
      this.provider.call({
        to: address,
        data: legacyRecovery.encodeFunctionData('hasActiveUnpauseProposal'),
        blockTag,
      }),
    ]);
    const decoder = expectedNonce === undefined ? legacyRecovery : nonceRecovery;
    const proposal = decoder.decodeFunctionResult('unpauseProposal', encoded);
    const [active] = legacyRecovery.decodeFunctionResult('hasActiveUnpauseProposal', activeEncoded);
    if (
      parent?.hash !== block.parentHash ||
      !active ||
      proposal.executed ||
      proposal.proposalNonce !== expectedNonce
    ) {
      throw new GovernedApprovalError(
        'Legacy proposal before the recovery block cannot be verified',
      );
    }
    return {
      scope: Number(proposal.scope),
      tradeId: (proposal.tradeId as bigint).toString(),
      incidentRef: proposal.incidentRef,
      createdAt: Number(proposal.createdAt),
      executed: true,
      legacyApprovalOrder: true,
    };
  }

  private async readSameBlockProposal(
    binding: Log,
    execution: TransactionReceipt,
    block: Block,
    expectedNonce: bigint | undefined,
  ): Promise<OnchainUnpauseProposal> {
    const proposalReceipt =
      binding.transactionHash === execution.hash
        ? execution
        : await this.provider.getTransactionReceipt(binding.transactionHash);
    const proposalLogs =
      proposalReceipt?.logs.filter(
        (log) => log.address.toLowerCase() === config.escrowAddress.toLowerCase(),
      ) ?? [];
    const bound = proposalLogs.find((log) => log.index === binding.index);
    const preceding = proposalLogs.find((log) => log.index === binding.index - 1);
    const identity = bound && this.parse(bound);
    const proposed = preceding && this.parse(preceding);
    if (
      proposalReceipt?.status !== 1 ||
      proposalReceipt.hash !== binding.transactionHash ||
      proposalReceipt.blockHash !== execution.blockHash ||
      binding.blockHash !== execution.blockHash ||
      identity?.name !== 'UnpauseProposalBound' ||
      proposed?.name !== 'UnpauseProposed' ||
      identity.args.incidentRef !== proposed.args.incidentRef ||
      (expectedNonce !== undefined && identity.args.proposalNonce !== expectedNonce)
    ) {
      throw new GovernedApprovalError('Proposal created in the recovery block cannot be verified');
    }
    return {
      scope: Number(proposed.args.scope),
      tradeId: (proposed.args.tradeId as bigint).toString(),
      incidentRef: proposed.args.incidentRef,
      createdAt: block.timestamp,
      executed: true,
    };
  }

  /** A log this ABI does not describe is another contract's; skip it. */
  private parse(log: { topics: readonly string[]; data: string }): ethers.LogDescription | null {
    try {
      return this.escrowInterface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      return null;
    }
  }
}
