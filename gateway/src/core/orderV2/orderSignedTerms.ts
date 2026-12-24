/** SPDX-License-Identifier: Apache-2.0 */
import { orderFundingIdentityV2, type OrderFundingRequestV2 } from '@agroasys/sdk';
import { GatewayError } from '../../errors';
import type { RicardianClient } from '../ricardianClient';
import { assertRicardianOrderSettlementPolicy } from '../ricardianOrderSettlementPolicy';

type Fields = Record<string, unknown> | undefined;
const field = (value: unknown, key: string): unknown => (value as Fields)?.[key];

/**
 * The order escrow holds money only for terms that the owning service registered and that contain exactly
 * the signed policy. An unreachable Ricardian service stops funding. It never counts as approval.
 */
export function createOrderSignedTermsCheck(ricardian: Pick<RicardianClient, 'getDocument'>) {
  return async (request: OrderFundingRequestV2, ownerServiceId: string): Promise<void> => {
    const hash = request.ricardianHash.slice(2);
    const document = await ricardian.getDocument(hash, ownerServiceId);
    let terms: unknown;
    try {
      terms = field(JSON.parse(String(document.canonicalJson)), 'terms');
    } catch {
      terms = undefined;
    }
    const commitment = field(field(terms, 'fulfillment_verification'), 'settlementPolicy');
    if (
      document.hash.toLowerCase().replace(/^0x/, '') !== hash ||
      field(commitment, 'policyHash') !== orderFundingIdentityV2(request).policyHash
    )
      throw new GatewayError(409, 'CONFLICT', 'The registered terms do not contain this policy');
    assertRicardianOrderSettlementPolicy(terms as Record<string, unknown>);
  };
}
