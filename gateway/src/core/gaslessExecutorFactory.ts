import type { UserActionAdapterBinding } from './userActionEngine/adapter';
import type { UserActionFundingVerifier } from './userActionFundingVerification';
import type { LoadUserActionHandoff } from './gaslessExecutionValidation';
/**
 * SPDX-License-Identifier: Apache-2.0
 */
import type { GaslessExecutorConfig } from './gaslessExecutorConfig';
import type { GaslessSettlementExecutor } from './gaslessExecutionTypes';
import type { GaslessRelayerBroadcastLock } from './gaslessSettlementExecutionService';
import { GatewayError } from '../errors';
import { createManagedSignerGaslessSettlementExecutor } from './gaslessManagedSignerExecutor';
import { createRawPrivateKeyGaslessSettlementExecutor } from './gaslessRawPrivateKeyExecutor';
import type { ManagedSignerValidationRecorder } from './managedSignerIntentValidation';
import type { GaslessTransactionOutcomeRecorder } from './gaslessTransactionOutcomeStore';
import type { GaslessNonceReservationStore } from './gaslessNonceReservationStore';

export function createEthersGaslessSettlementExecutor(
  config: GaslessExecutorConfig,
  dependencies?: {
    userActionAdapter?: UserActionAdapterBinding;
    loadUserActionHandoff?: LoadUserActionHandoff;
    verifyUserActionFunding?: UserActionFundingVerifier;
    recordValidationEvidence?: ManagedSignerValidationRecorder;
    recordTransactionOutcome: GaslessTransactionOutcomeRecorder;
    nonceReservationStore: GaslessNonceReservationStore;
    signingLock?: GaslessRelayerBroadcastLock;
  },
): GaslessSettlementExecutor {
  if (config.gaslessSignerCustodyMode && config.gaslessSignerCustodyMode !== 'raw_private_key') {
    return createManagedSignerGaslessSettlementExecutor(config, dependencies);
  }

  if (!dependencies?.recordTransactionOutcome) {
    throw new GatewayError(
      503,
      'UPSTREAM_UNAVAILABLE',
      'Gasless transaction outcome persistence is not configured',
    );
  }
  return createRawPrivateKeyGaslessSettlementExecutor(
    config,
    dependencies.recordTransactionOutcome,
    dependencies.loadUserActionHandoff,
    dependencies.verifyUserActionFunding,
    { adapter: dependencies.userActionAdapter, nonces: dependencies.nonceReservationStore },
    dependencies.signingLock,
  );
}
