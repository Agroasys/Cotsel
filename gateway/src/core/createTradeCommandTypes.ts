/** SPDX-License-Identifier: Apache-2.0 */
import type { GaslessCreateTradeExecutionInput } from './gaslessExecutionTypes';

export type CommandState =
  'pending' | 'leased' | 'signing' | 'unknown' | 'completed' | 'observed' | 'dead_letter';
export type CommandEvent =
  | 'accepted'
  | 'claimed'
  | 'retry_scheduled'
  | 'signing'
  | 'unknown'
  | 'completed'
  | 'observed'
  | 'dead_letter'
  | 'redriven';

export interface CreateTradeCommandDraft {
  commandId: string;
  fingerprint: string;
  input: GaslessCreateTradeExecutionInput;
  tokenAddress: string;
  /** The terms were checked before acceptance, so a later Ricardian outage cannot strand the command. */
  termsVerified?: boolean;
}

/**
 * `terms_unavailable` means only that the terms could not be read. It does not use up an attempt: the
 * command waits until the terms are readable or its authorization expires, which ends it as invalid.
 */
export type PreSigningFailure =
  'pre_signing_validation' | 'pre_signing_unavailable' | 'terms_unavailable';

export interface CreateTradeCommandClaim {
  commandId: string;
  token: string;
  generation: string;
  input: GaslessCreateTradeExecutionInput;
  termsVerified: boolean;
}

export interface CreateTradeCommandObservation {
  commandId: string;
  handoffId: string;
  requestId: string;
  state: CommandState;
  redriveEligible?: boolean;
  generation: string;
  attempts: number;
  transactionHash: string | null;
  outcomeStatus: string | null;
  currentOutcomeHash: string | null;
  currentOutcomeFailure: string | null;
  failureCode: string | null;
  updatedAt: Date;
}

export interface CreateTradeRedriveRequest {
  commandId: string;
  generation: string;
  actor: string;
  reason: string;
  evidenceReference: string;
}
