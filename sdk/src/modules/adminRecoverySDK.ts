/** SPDX-License-Identifier: Apache-2.0 */
import { Client } from '../client';
import { ethers } from 'ethers';
import { AuthorizationError, ValidationError } from '../types/errors';
import { PauseScope, type GovernanceResult, type UnpauseProposal } from '../types/governance';
import { executeUnpauseProposalAction, readUnpauseProposal } from './adminRecovery';
import {
  sendRecoveryTransaction,
  encodeClearanceCertificate,
  type ReconciliationClearanceCertificate,
} from './reconciliationClearance';

/** Direct-wallet recovery methods resolve the escrow's immutable recovery authority. */
export class AdminRecoverySDK extends Client {
  protected async verifyAdmin(adminSigner: ethers.Signer): Promise<void> {
    await this.assertSignerCompatibility(adminSigner, 'Admin signer');

    const adminAddress = await adminSigner.getAddress();
    const isAdmin = await this.isAdmin(adminAddress);

    if (!isAdmin) {
      throw new AuthorizationError('Caller is not an authorized admin', { address: adminAddress });
    }
  }

  async proposeUnpause(
    scope: PauseScope,
    tradeId: bigint,
    incidentRef: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    await this.verifyAdmin(adminSigner);
    if (!ethers.isHexString(incidentRef, 32) || incidentRef === ethers.ZeroHash) {
      throw new ValidationError('incidentRef must be a non-zero bytes32 incident reference');
    }
    if (scope !== PauseScope.TRADE && tradeId !== 0n) {
      throw new ValidationError('tradeId must be zero unless the trade pause scope is selected');
    }

    return sendRecoveryTransaction(this.contract, adminSigner, 'proposeUnpause', [
      scope,
      tradeId,
      incidentRef,
    ]);
  }

  async containReconciliation(
    tradeId: bigint,
    incidentRef: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    await this.verifyAdmin(adminSigner);
    return sendRecoveryTransaction(this.contract, adminSigner, 'containReconciliation', [
      tradeId,
      incidentRef,
    ]);
  }

  async refreshProtection(
    scope: PauseScope,
    tradeId: bigint,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    await this.verifyAdmin(adminSigner);
    return sendRecoveryTransaction(this.contract, adminSigner, 'refreshProtection', [
      scope,
      tradeId,
    ]);
  }

  async proposeReconciliationUnpause(
    incidentRef: string,
    certificate: ReconciliationClearanceCertificate,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    await this.verifyAdmin(adminSigner);
    return sendRecoveryTransaction(this.contract, adminSigner, 'proposeReconciliationUnpause', [
      certificate.tradeId,
      incidentRef,
      encodeClearanceCertificate(certificate),
    ]);
  }

  async proposeGlobalUnpause(
    incidentRef: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    return this.proposeUnpause(PauseScope.GLOBAL, 0n, incidentRef, adminSigner);
  }

  async proposeClaimsUnpause(
    incidentRef: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    return this.proposeUnpause(PauseScope.CLAIMS, 0n, incidentRef, adminSigner);
  }

  async proposeTradeUnpause(
    tradeId: bigint,
    incidentRef: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    return this.proposeUnpause(PauseScope.TRADE, tradeId, incidentRef, adminSigner);
  }

  async getUnpauseProposal(): Promise<UnpauseProposal> {
    return readUnpauseProposal(this.contract);
  }

  async approveUnpause(
    expectedProposalNonce: bigint,
    expectedProposalHash: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    await this.verifyAdmin(adminSigner);
    return executeUnpauseProposalAction(
      this.contract,
      'approveUnpause',
      expectedProposalNonce,
      expectedProposalHash,
      adminSigner,
    );
  }

  async cancelUnpauseProposal(
    expectedProposalNonce: bigint,
    expectedProposalHash: string,
    adminSigner: ethers.Signer,
  ): Promise<GovernanceResult> {
    await this.verifyAdmin(adminSigner);
    return executeUnpauseProposalAction(
      this.contract,
      'cancelUnpauseProposal',
      expectedProposalNonce,
      expectedProposalHash,
      adminSigner,
    );
  }
}
