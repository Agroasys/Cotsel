import type { SettlementFundedBinding } from '@agroasys/sdk';
import type { OracleTriggerFinality } from './trigger-finality';
import type { TriggerStatus, TriggerType } from '../types/trigger';

export interface TriggerRequest {
  fundedBinding?: SettlementFundedBinding;
  tradeId: string;
  requestId: string;
  triggerType: TriggerType;
  requestHash?: string;
  isRedrive?: boolean;
  /** The trigger the operator reviewed. A re-drive refuses if the action has moved on since. */
  expectedIdempotencyKey?: string;
}

export interface TriggerResponse {
  idempotencyKey: string;
  actionKey: string;
  requestId: string;
  status: TriggerStatus;
  txHash?: string;
  blockNumber?: number;
  idempotent: boolean;
  message: string;
  /** Shared WP-2 finality position; absent when the trigger owns no transaction. */
  finality?: OracleTriggerFinality | null;
}
