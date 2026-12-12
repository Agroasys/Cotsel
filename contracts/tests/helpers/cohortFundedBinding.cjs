/** SPDX-License-Identifier: Apache-2.0 */
module.exports = function cohortFundedBinding({ configuration, funding }) {
  const { params, receipt } = funding;
  return {
    scopeVersion: 'agroasys.funded-settlement-binding.v1',
    ownerServiceId: 'local-fixture',
    sourceOperationId: configuration.namespace,
    phase: 'initial_release_after_custody_and_documents',
    chainId: String(configuration.chainId),
    escrowAddress: configuration.contractAddress,
    tokenAddress: configuration.tokenAddress,
    tradeId: '1',
    buyerAddress: params.buyer,
    supplierAddress: params.supplier,
    ricardianHash: params.ricardianHash,
    totalAmount: String(params.totalAmount),
    logisticsAmount: String(params.logisticsAmount),
    platformFeesAmount: String(params.platformFeesAmount),
    supplierFirstTranche: String(params.supplierFirstTranche),
    supplierSecondTranche: String(params.supplierSecondTranche),
    supplierPayoutAmount: String(params.supplierFirstTranche),
    treasuryAccrualAmount: String(params.logisticsAmount + params.platformFeesAmount),
    buyerRefundAmount: '0',
    fundingTransactionHash: receipt.hash,
    fundingBlockNumber: String(receipt.blockNumber),
    fundingBlockHash: receipt.blockHash,
    originalFundingFingerprint: 'a'.repeat(64),
  };
};
