/** SPDX-License-Identifier: Apache-2.0 */
import type { GatewayConfig } from '../config/env';
import { createConfiguredDownstreamServiceRegistry } from './configuredServiceRegistry';
import { RicardianClient } from './ricardianClient';
import { ServiceOrchestrator } from './serviceOrchestrator';
import { createVersionOneTermsCheck } from './versionOneTerms';

/** The clients of the services behind the Gateway. They share one registry. */
export function createDownstreamClients(config: GatewayConfig) {
  const orchestrator = new ServiceOrchestrator(createConfiguredDownstreamServiceRegistry(config));
  const ricardianClient = new RicardianClient(orchestrator);
  return {
    orchestrator,
    ricardianClient,
    requireVersionOneTerms: createVersionOneTermsCheck(
      ricardianClient,
      config.ricardianHistoricalOwners,
    ),
  };
}
