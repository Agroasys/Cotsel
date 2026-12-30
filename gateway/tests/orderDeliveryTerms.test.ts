/** SPDX-License-Identifier: Apache-2.0 */
import { hashOrderSettlementPolicyV2 } from '@agroasys/sdk';
import { id, ZeroHash } from 'ethers';
import { assertRicardianOrderSettlementPolicy } from '../src/core/ricardianOrderSettlementPolicy';

type Term = 'FCA' | 'FOB' | 'CIP' | 'CIF';
const onBoard = {
  stage: 'origin_custody',
  key: 'on_board_bill_of_lading',
  issuer: 'Carrier',
  responsibleParty: 'carrier',
};
const lossDocuments = [
  { key: 'loss_certificate', issuer: 'Carrier' },
  { key: 'casualty_report', issuer: 'Surveyor' },
];

/** Synthetic terms. The marketplace test uses the same values and expects the same hashes. */
function signedTerms(term: Term, lossHours: number | null = 120, issuerRole?: string) {
  const milestone = term === 'FOB' || term === 'CIF' ? 'on_board' : 'carrier_custody';
  const deliveryPoint = milestone === 'on_board' ? 'Loading Port' : 'Origin Terminal';
  const role = issuerRole ? { issuerRole } : {};
  const documents = milestone === 'on_board' ? [{ ...onBoard, ...role }] : [];
  const rows = documents.map((rule) => [
    rule.key,
    rule.issuer,
    rule.responsibleParty,
    ...Object.values(role),
  ]);
  const terms = {
    fundingExpiresAt: '1800504000',
    originHandoverBy: '1800849600',
    dispatchBy: '1801022400',
    deliveryBy: '1805601600',
    longStopAt: '1807761600',
    minimumNetGrams: '99000000000',
    maximumNetGrams: '101000000000',
    inspectionSeconds: 259200,
    cureSeconds: 432000,
    allowsDeemedAcceptance: true,
    reinspectionSeconds: 0,
    allowsOriginRefund: true,
    feesKeptBeforeOrigin: '0',
    originEvidenceHash: id(
      JSON.stringify([
        'agroasys.origin-evidence.v2',
        term,
        milestone,
        deliveryPoint,
        'Loading Port',
        'whole_agreed_quantity',
        deliveryPoint,
        'Example Lines',
        false,
        rows,
      ]),
    ),
    destinationEvidenceHash: id(
      JSON.stringify([
        'agroasys.destination-evidence.v1',
        'Final warehouse',
        'Buyer receiving company',
        'Final warehouse',
        null,
        false,
        'documented',
        [],
      ]),
    ),
    deliveryTerm: ['FCA', 'FOB', 'CIP', 'CIF'].indexOf(term) + 1,
    lossReviewSeconds: (lossHours ?? 0) * 3600,
    lossEvidenceHash:
      lossHours === null
        ? ZeroHash
        : id(
            JSON.stringify([
              'agroasys.loss-evidence.v1',
              [
                ['casualty_report', 'Surveyor'],
                ['loss_certificate', 'Carrier'],
              ],
            ]),
          ),
  };
  return {
    version: 1,
    originCustody: { location: deliveryPoint, receivingParty: 'Example Lines' },
    destinationReceiptMode: 'assigned_carrier',
    destinationHandoverLocation: 'Final warehouse',
    destinationReceivingParty: 'Buyer receiving company',
    destinationDeliveryDeadline: '2027-03-21T04:00:00.000Z',
    inspectionLocation: 'Final warehouse',
    inspectionHours: 72,
    minimumNetGrams: '99000000000',
    maximumNetGrams: '101000000000',
    deemedAcceptanceAllowed: true,
    requiredDocuments: documents,
    deliveryTerms: {
      term,
      milestone,
      deliveryPoint,
      loadingPort: 'Loading Port',
      completionDeclaration: 'whole_agreed_quantity',
      lossReview: lossHours === null ? null : { hours: lossHours, documents: lossDocuments },
    },
    settlementPolicy: {
      protocol: 'order_v2',
      policyHash: hashOrderSettlementPolicyV2(terms as never),
      terms,
    },
  };
}
type Signed = ReturnType<typeof signedTerms>;
const check = (fulfillment_verification: unknown) => () =>
  assertRicardianOrderSettlementPolicy({ fulfillment_verification });

describe('signed delivery terms', () => {
  it.each(['FCA', 'FOB', 'CIP', 'CIF'] as const)('accepts complete %s terms', (term) => {
    expect(check(signedTerms(term))).not.toThrow();
    expect(check(signedTerms(term, null))).not.toThrow();
  });

  it('keeps one hash for each term', () => {
    expect(
      (['FCA', 'FOB', 'CIP', 'CIF'] as const).map(
        (term) => signedTerms(term).settlementPolicy.policyHash,
      ),
    ).toMatchInlineSnapshot(`
     [
       "0x9adfd50d2be6ebaafe449ebcc57faf865acfda12369e0b5ff26aa2a5ca5c4216",
       "0xefe1ccc0e64128cf283d281c0ae9b087f0a5376e3aac8512e37f721890611de3",
       "0x1fd4a4a6fe8205058c6c52b752443d8963c31eaa2827bdc6a09d7adb97352a36",
       "0x7a78a01a6b02bfdf1c378d9dde67d7a0bb96c30267241c767378e9869254952a",
     ]
    `);
  });

  const changed: Record<string, (signed: Signed) => unknown> = {
    'another term in the text': (signed) => ({
      ...signed,
      deliveryTerms: { ...signed.deliveryTerms, term: 'FCA' },
    }),
    'another delivery point in the text': (signed) => ({
      ...signed,
      deliveryTerms: { ...signed.deliveryTerms, deliveryPoint: 'Elsewhere' },
    }),
    'an earlier milestone than the term has': (signed) => ({
      ...signed,
      deliveryTerms: { ...signed.deliveryTerms, milestone: 'on_board' },
    }),
    'a partial completion declaration': (signed) => ({
      ...signed,
      deliveryTerms: { ...signed.deliveryTerms, completionDeclaration: 'part' },
    }),
    'no readable delivery terms': (signed) => ({ ...signed, deliveryTerms: undefined }),
    'another loss period in the text': (signed) => ({
      ...signed,
      deliveryTerms: {
        ...signed.deliveryTerms,
        lossReview: { hours: 48, documents: lossDocuments },
      },
    }),
    'other loss documents in the text': (signed) => ({
      ...signed,
      deliveryTerms: {
        ...signed.deliveryTerms,
        lossReview: { hours: 120, documents: lossDocuments.slice(1) },
      },
    }),
    'a hidden loss review': (signed) => ({
      ...signed,
      deliveryTerms: { ...signed.deliveryTerms, lossReview: null },
    }),
  };
  it.each(Object.keys(changed))('refuses %s', (name) => {
    expect(check(changed[name](signedTerms('CIP')))).toThrow('differs from the Ricardian terms');
  });

  it('binds the agreed role of a document issuer', () => {
    const signed = signedTerms('FOB', 120, 'carrier');
    expect(check(signed)).not.toThrow();
    expect(check({ ...signed, requiredDocuments: [onBoard] })).toThrow();
  });

  it('needs proof of loading for terms that deliver on board', () => {
    expect(check({ ...signedTerms('FOB'), requiredDocuments: [] })).toThrow();
  });
});
