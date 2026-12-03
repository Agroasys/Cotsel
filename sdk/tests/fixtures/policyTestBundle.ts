import type { PolicyBundle, PolicyCommandDefinition } from '../../src/policy/policyEngine';

/** A small bundle for engine tests: an owner rule, a dependent rule and a limit rule. */
export interface Facts {
  amount: number;
  limit: number;
  owner: string | null;
}

export const definition: PolicyCommandDefinition<Facts> = {
  command: 'test.command',
  requiredFacts: ['amount', 'limit', 'owner'],
  rules: [
    {
      id: 'owner_present',
      reasonCode: 'POL_OWNER_REQUIRED',
      description: 'An owner is named.',
      evaluate: (f) => f.owner !== null,
    },
    {
      id: 'owner_is_alice',
      reasonCode: 'POL_OWNER_MISMATCH',
      description: 'The owner is alice.',
      dependsOn: ['owner_present'],
      evaluate: (f) => f.owner === 'alice',
    },
    {
      id: 'within_limit',
      reasonCode: 'POL_LIMIT_EXCEEDED',
      description: 'The amount is within the limit.',
      evaluate: (f) => f.amount <= f.limit,
    },
  ],
};

export const bundle: PolicyBundle = {
  bundleId: 'test.bundle',
  version: 1,
  templates: [],
  commands: { 'test.command': definition },
};

export const allowed: Facts = { amount: 5, limit: 10, owner: 'alice' };
