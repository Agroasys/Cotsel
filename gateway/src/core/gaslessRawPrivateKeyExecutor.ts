import type { GaslessRelayerBroadcastLock } from './gaslessSettlementExecutionService';
import { bindUserActionCustodyPolicy } from './userActionEngine/custodyBinding';
import {
  requireUserActionAdapter,
  type UserActionAdapterBinding,
} from './userActionEngine/adapter';
import type { GaslessNonceReservationStore } from './gaslessNonceReservationStore';
import {
  createUserActionFundingVerifier,
  type UserActionFundingVerifier,
} from './userActionFundingVerification';
import { createGaslessFinalityVerifier } from './gaslessChainFinality';
import {
  requireReviewedUserActionCapability,
  validateBoundUserAction,
  type LoadUserActionHandoff,
} from './gaslessExecutionValidation';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { Contract, Interface, TransactionReceipt, Wallet } from 'ethers';
import type { TransactionRequest, TransactionResponse } from 'ethers';
import { AgroasysEscrow__factory } from '@agroasys/sdk';
import { createManagedRpcProvider } from '@agroasys/sdk/rpc/failoverProvider';
import { GatewayError } from '../errors';
import type { GaslessExecutorConfig } from './gaslessExecutorConfig';
import type {
  GaslessCreateTradeExecutionInput,
  GaslessExecutionReceipt,
  GaslessSettlementExecutor,
  GaslessWalletUsdcTransferExecutionInput,
} from './gaslessExecutionTypes';
import {
  broadcastPersistedGaslessTransaction,
  GaslessTransactionOutcomePendingError,
  GaslessTransactionRevertedError,
  persistGaslessTerminalOutcome,
} from './gaslessTransactionLifecycle';
import type { GaslessTransactionOutcomeRecorder } from './gaslessTransactionOutcomeStore';
import {
  buildCreateTradeArguments,
  buildWalletUsdcTransferArguments,
  USDC_AUTHORIZATION_ABI,
} from './gaslessTransactionEncoding';

export function createRawPrivateKeyGaslessSettlementExecutor(
  config: GaslessExecutorConfig,
  transactionOutcomeRecorder: GaslessTransactionOutcomeRecorder,
  loadUserActionHandoff?: LoadUserActionHandoff,
  verifyFunding: UserActionFundingVerifier = createUserActionFundingVerifier(config),
  userActionDependencies?: {
    adapter?: UserActionAdapterBinding;
    nonces: GaslessNonceReservationStore;
  },
  signingLock?: GaslessRelayerBroadcastLock,
): GaslessSettlementExecutor {
  if (!config.gaslessExecutorPrivateKey) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Gasless executor signer is not configured',
    );
  }

  const provider = createManagedRpcProvider(config.rpcUrl, config.rpcFallbackUrls, {
    chainId: config.chainId,
    quorum: config.rpcQuorum,
  });
  const finality = createGaslessFinalityVerifier(config);
  const signer = new Wallet(config.gaslessExecutorPrivateKey, provider);
  const escrow = AgroasysEscrow__factory.connect(config.escrowAddress, signer);
  const usdc = new Contract(config.usdcAddress, USDC_AUTHORIZATION_ABI, signer);
  const escrowInterface = new Interface(AgroasysEscrow__factory.abi);
  const usdcInterface = new Interface(USDC_AUTHORIZATION_ABI);
  const gaslessMaxGasLimit = config.gaslessMaxGasLimit ?? 1_500_000n;
  const gaslessMaxFeePerGasWei = config.gaslessMaxFeePerGasWei ?? 50_000_000_000n;
  const gaslessMaxNativeCostWei = config.gaslessMaxNativeCostWei ?? 100_000_000_000_000_000n;
  const gaslessMinExecutorBalanceWei = config.gaslessMinExecutorBalanceWei ?? 0n;
  const gaslessReceiptTimeoutMs = config.gaslessReceiptTimeoutMs ?? 120_000;

  async function assertSignerBalance(): Promise<{ executorAddress: string; balance: bigint }> {
    const executorAddress = await signer.getAddress();
    const balance = await provider.getBalance(executorAddress);
    if (balance < gaslessMinExecutorBalanceWei) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Gasless executor balance is below floor',
        {
          balanceWei: balance.toString(),
          minBalanceWei: gaslessMinExecutorBalanceWei.toString(),
        },
      );
    }

    return { executorAddress, balance };
  }

  async function waitForConfirmedReceipt(tx: {
    hash: string;
    wait: (confirms?: number, timeout?: number) => Promise<TransactionReceipt | null>;
  }): Promise<GaslessExecutionReceipt> {
    let receipt;
    try {
      receipt = await tx.wait(1, gaslessReceiptTimeoutMs);
    } catch {
      throw new GaslessTransactionOutcomePendingError(
        tx.hash,
        'confirmation_pending',
        'Gasless transaction confirmation requires reconciliation',
      );
    }
    if (!receipt) {
      throw new GaslessTransactionOutcomePendingError(
        tx.hash,
        'confirmation_pending',
        'Gasless transaction confirmation requires reconciliation',
      );
    }
    let finalizedEvidence;
    try {
      finalizedEvidence = await finality.verifyReceipt(config.chainId, tx.hash, receipt);
    } catch {
      finalizedEvidence = null;
    }
    if (!finalizedEvidence)
      throw new GaslessTransactionOutcomePendingError(
        tx.hash,
        'confirmation_pending',
        'Gasless transaction awaits finalized chain evidence',
      );
    const outcome = {
      finalityEvidence: finalizedEvidence,
      blockNumber: BigInt(receipt.blockNumber).toString(),
      blockHash: receipt.blockHash,
      gasUsed: BigInt(receipt.gasUsed ?? 0n).toString(),
      effectiveGasPriceWei: BigInt(receipt.gasPrice ?? 0n).toString(),
    };
    if (receipt.status !== 1) {
      await persistGaslessTerminalOutcome(transactionOutcomeRecorder, tx.hash, 'reverted', outcome);
      throw new GaslessTransactionRevertedError(tx.hash, outcome.blockNumber);
    }

    const executorAddress = await signer.getAddress();
    const executorBalance = await provider.getBalance(executorAddress);
    const gasUsed = BigInt(receipt.gasUsed ?? 0n);
    const effectiveGasPriceWei = BigInt(receipt.gasPrice ?? 0n);
    await persistGaslessTerminalOutcome(transactionOutcomeRecorder, tx.hash, 'confirmed', outcome);

    return {
      txHash: tx.hash,
      finalityEvidence: finalizedEvidence,
      blockNumber: BigInt(receipt.blockNumber).toString(),
      gasUsed: gasUsed.toString(),
      effectiveGasPriceWei: effectiveGasPriceWei.toString(),
      nativeCostWei: (gasUsed * effectiveGasPriceWei).toString(),
      executorAddress,
      executorBalanceWei: executorBalance.toString(),
    };
  }

  async function simulate(input: GaslessCreateTradeExecutionInput): Promise<bigint> {
    await assertSignerBalance();
    const args = buildCreateTradeArguments(input);
    await escrow.createTradeWithAuthorization.staticCall(...args);
    const gasEstimate = await escrow.createTradeWithAuthorization.estimateGas(...args);
    if (gasEstimate > gaslessMaxGasLimit) {
      throw new GatewayError(
        400,
        'VALIDATION_ERROR',
        'Gasless create-trade gas estimate exceeds cap',
        {
          gasEstimate: gasEstimate.toString(),
          gasCap: gaslessMaxGasLimit.toString(),
        },
      );
    }

    return gasEstimate;
  }

  async function assertGasSpendCap(gasEstimate: bigint): Promise<{
    maxFeePerGas?: bigint;
    maxPriorityFeePerGas?: bigint;
    gasPrice?: bigint;
  }> {
    const feeData = await provider.getFeeData();
    const effectiveFeePerGasWei = feeData.maxFeePerGas ?? feeData.gasPrice;
    if (!effectiveFeePerGasWei) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Gasless relayer could not resolve chain fee data',
      );
    }

    if (effectiveFeePerGasWei > gaslessMaxFeePerGasWei) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Gasless relayer fee-per-gas cap exceeded',
        {
          feePerGasWei: effectiveFeePerGasWei.toString(),
          maxFeePerGasWei: gaslessMaxFeePerGasWei.toString(),
        },
      );
    }

    const estimatedNativeCostWei = gasEstimate * effectiveFeePerGasWei;
    if (estimatedNativeCostWei > gaslessMaxNativeCostWei) {
      throw new GatewayError(
        503,
        'UPSTREAM_UNAVAILABLE',
        'Gasless relayer native spend cap exceeded',
        {
          estimatedNativeCostWei: estimatedNativeCostWei.toString(),
          maxNativeCostWei: gaslessMaxNativeCostWei.toString(),
        },
      );
    }

    if (feeData.maxFeePerGas) {
      return {
        maxFeePerGas: feeData.maxFeePerGas,
        ...(feeData.maxPriorityFeePerGas
          ? { maxPriorityFeePerGas: feeData.maxPriorityFeePerGas }
          : {}),
      };
    }

    return { gasPrice: effectiveFeePerGasWei };
  }

  async function simulateWalletUsdcTransfer(
    input: GaslessWalletUsdcTransferExecutionInput,
  ): Promise<bigint> {
    await assertSignerBalance();
    const transfer = usdc.getFunction('transferWithAuthorization');
    const args = buildWalletUsdcTransferArguments(input);
    await transfer.staticCall(...args);
    const gasEstimate = await transfer.estimateGas(...args);
    if (gasEstimate > gaslessMaxGasLimit) {
      throw new GatewayError(
        400,
        'VALIDATION_ERROR',
        'Sponsored USDC transfer gas estimate exceeds cap',
        { gasEstimate: gasEstimate.toString(), gasCap: gaslessMaxGasLimit.toString() },
      );
    }
    return gasEstimate;
  }

  async function signAndBroadcast(
    input: {
      requestId: string;
      operation: string;
      resourceType: 'settlement_handoff' | 'platform_transfer';
      resourceId: string;
      sourceApiKeyId?: string | null;
      destinationAddress: string;
      data: string;
    },
    gasLimit: bigint,
    feeOverrides: {
      maxFeePerGas?: bigint;
      maxPriorityFeePerGas?: bigint;
      gasPrice?: bigint;
    },
  ): Promise<TransactionResponse> {
    const transaction: TransactionRequest = {
      to: input.destinationAddress,
      chainId: config.chainId,
      value: 0n,
      data: input.data,
      nonce: await provider.getTransactionCount(signer.address, 'pending'),
      gasLimit,
      ...feeOverrides,
    };
    const signedTransaction = await signer.signTransaction(transaction);
    return broadcastPersistedGaslessTransaction(
      signedTransaction,
      {
        applicationRequestId: input.requestId,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        operation: input.operation,
        sourceApiKeyId: input.sourceApiKeyId ?? null,
      },
      transactionOutcomeRecorder,
      (signed) => provider.broadcastTransaction(signed),
    );
  }

  userActionDependencies?.adapter?.bindCustody(
    bindUserActionCustodyPolicy(config, {
      provider,
      nonces: userActionDependencies.nonces,
      outcomes: transactionOutcomeRecorder,
      finality,
      signer: { mode: 'raw', wallet: signer },
    }),
  );
  return {
    async simulateCreateTrade(input) {
      return {
        gasEstimate: await simulate(input),
      };
    },

    async executeCreateTrade(input) {
      const gasEstimate = await simulate(input);
      const feeOverrides = await assertGasSpendCap(gasEstimate);
      const send = async () =>
        await signAndBroadcast(
          {
            requestId: input.requestId,
            operation: input.action,
            resourceType: 'settlement_handoff',
            resourceId: input.handoffId,
            destinationAddress: config.escrowAddress,
            data: escrowInterface.encodeFunctionData(
              'createTradeWithAuthorization',
              buildCreateTradeArguments(input),
            ),
          },
          gasEstimate,
          feeOverrides,
        );
      const tx = await (signingLock ? signingLock.runExclusive(send) : send());

      return {
        txHash: tx.hash,
        receipt: await waitForConfirmedReceipt(tx),
      };
    },

    async simulateUserAction(input) {
      await validateBoundUserAction(
        input,
        loadUserActionHandoff,
        config.usdcAddress,
        verifyFunding,
        userActionDependencies?.adapter?.isCommittedReplay,
      );
      requireReviewedUserActionCapability();
      return requireUserActionAdapter(userActionDependencies?.adapter).simulate(input);
    },

    async executeUserAction(input) {
      await validateBoundUserAction(
        input,
        loadUserActionHandoff,
        config.usdcAddress,
        verifyFunding,
        userActionDependencies?.adapter?.isCommittedReplay,
      );
      requireReviewedUserActionCapability();
      return requireUserActionAdapter(userActionDependencies?.adapter).execute(input);
    },

    async simulateWalletUsdcTransfer(input) {
      return { gasEstimate: await simulateWalletUsdcTransfer(input) };
    },

    async executeWalletUsdcTransfer(input) {
      const gasEstimate = await simulateWalletUsdcTransfer(input);
      const feeOverrides = await assertGasSpendCap(gasEstimate);
      const send = async () =>
        await signAndBroadcast(
          {
            requestId: input.requestId,
            operation: input.action,
            resourceType: 'platform_transfer',
            resourceId: input.platformTransferId,
            sourceApiKeyId: input.sourceApiKeyId ?? null,
            destinationAddress: config.usdcAddress,
            data: usdcInterface.encodeFunctionData(
              'transferWithAuthorization',
              buildWalletUsdcTransferArguments(input),
            ),
          },
          gasEstimate,
          feeOverrides,
        );
      const tx = await (signingLock ? signingLock.runExclusive(send) : send());
      return {
        txHash: tx.hash,
        receipt: await waitForConfirmedReceipt(tx),
      };
    },
  };
}
