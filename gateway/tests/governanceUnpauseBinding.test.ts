/** SPDX-License-Identifier: Apache-2.0 */
import { Interface } from 'ethers';
import { EscrowRecoveryRegistry__factory } from '@agroasys/sdk';
import { startGovernanceEvidenceServer } from './support/governanceEvidenceHarness';
import type { UnpauseProposalState } from '../src/core/governanceStatusService';
import { ensurePreparedSigningPayload } from '../src/core/governanceSigning';

const incidentRef = `0x${'12'.repeat(32)}`;
const proposal = (): UnpauseProposalState => ({
  hasActiveProposal: true,
  executed: false,
  approvalCount: 0,
  scope: 'GLOBAL',
  tradeId: '0',
  incidentRef,
  proposalNonce: '19',
  proposalHash: '0x' + '1'.repeat(64),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
});
const contract = new Interface(EscrowRecoveryRegistry__factory.abi);
async function prepare(baseUrl: string, endpoint: string, key: string, extra: object = {}) {
  const response = await fetch(`${baseUrl}/governance/${endpoint}/prepare`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer sess-admin',
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      signerWallet: '0x00000000000000000000000000000000000000aa',
      audit: {
        reason: 'Bind the precise governed recovery action.',
        ticketRef: 'COTSEL-641',
        evidenceLinks: [{ kind: 'ticket', uri: 'https://example.test/COTSEL-641' }],
      },
      ...extra,
    }),
  });
  return { status: response.status, body: await response.json() };
}

describe('unpause proposal identity across Gateway signing and handoff', () => {
  it.each(['CLAIMS', 'TRADE'] as const)(
    'does not require an active Oracle for %s recovery',
    async (scope) => {
      const h = await startGovernanceEvidenceServer(proposal(), undefined);
      try {
        const status = await h.governanceStatusService.getGovernanceStatus();
        jest
          .mocked(h.governanceStatusService.getGovernanceStatus)
          .mockResolvedValue({ ...status, oracleActive: false });
        const result = await prepare(h.baseUrl, 'unpause/proposal', `inactive-oracle-${scope}`, {
          scope,
          tradeId: '0',
          incidentRef,
        });
        expect(result.status).toBe(200);
      } finally {
        h.server.close();
      }
    },
  );

  it.each(['GLOBAL', 'CLAIMS', 'TRADE'] as const)(
    'prepares the real %s proposal selector and explicit incident',
    async (scope) => {
      const h = await startGovernanceEvidenceServer(proposal(), undefined);
      try {
        const result = await prepare(h.baseUrl, 'unpause/proposal', `propose-${scope}`, {
          scope,
          tradeId: '0',
          incidentRef,
        });
        expect(result.status).toBe(200);
        expect(result.body.data.signing.txRequest.data).toBe(
          contract.encodeFunctionData('proposeUnpause', [
            ['GLOBAL', 'CLAIMS', 'TRADE'].indexOf(scope),
            '0',
            incidentRef,
          ]),
        );
      } finally {
        h.server.close();
      }
    },
  );

  it.each([undefined, `0x${'00'.repeat(32)}`, 'incident-label'])(
    'rejects an absent, zero or malformed incident (%s)',
    async (value) => {
      const h = await startGovernanceEvidenceServer(proposal(), undefined);
      try {
        expect(
          (
            await prepare(h.baseUrl, 'unpause/proposal', 'bad-incident', {
              scope: 'GLOBAL',
              incidentRef: value,
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await prepare(h.baseUrl, 'claims/unpause', 'bad-claims-incident', {
              incidentRef: value,
            })
          ).status,
        ).toBe(400);
      } finally {
        h.server.close();
      }
    },
  );

  it('turns the existing claims endpoint into a CLAIMS proposal rather than a unilateral unpause', async () => {
    const h = await startGovernanceEvidenceServer(proposal(), undefined);
    try {
      const result = await prepare(h.baseUrl, 'claims/unpause', 'claims-proposal', { incidentRef });
      expect(result.status).toBe(200);
      expect(result.body.data.signing.contractMethod).toBe('proposeUnpause');
      expect(result.body.data.signing.txRequest.data).toBe(
        contract.encodeFunctionData('proposeUnpause', [1, '0', incidentRef]),
      );
    } finally {
      h.server.close();
    }
  });

  it.each(['approve', 'cancel'])(
    'binds %s to the same tuple nonce and rejects replacement before handoff',
    async (verb) => {
      const h = await startGovernanceEvidenceServer(proposal(), undefined);
      try {
        const read = jest.mocked(h.governanceStatusService.getUnpauseProposalState);
        read
          .mockResolvedValueOnce(proposal())
          .mockResolvedValue({ ...proposal(), proposalNonce: '20' });
        const result = await prepare(h.baseUrl, `unpause/proposal/${verb}`, `replace-${verb}`);
        expect(result.status).toBe(409);
        expect(result.body.error.message).toContain('changed before wallet handoff');
      } finally {
        h.server.close();
      }
    },
  );

  it('deduplicates and audits exact proposal identities, and rejects audit-binding tampering', async () => {
    const h = await startGovernanceEvidenceServer(proposal(), undefined);
    try {
      const a = await prepare(h.baseUrl, 'unpause/proposal/approve', 'approve-19');
      expect(a.status).toBe(200);
      expect(a.body.data.signing.txRequest.data).toBe(
        contract.encodeFunctionData('approveUnpause', ['19', '0x' + '1'.repeat(64)]),
      );
      jest
        .mocked(h.governanceStatusService.getUnpauseProposalState)
        .mockResolvedValue({ ...proposal(), proposalNonce: '20' });
      const b = await prepare(h.baseUrl, 'unpause/proposal/approve', 'approve-20');
      expect(b.status).toBe(200);
      expect(a.body.data.intentKey).not.toBe(b.body.data.intentKey);
      const stored = (await h.governanceActionStore.get(a.body.data.actionId))!;
      expect(stored.audit.unpauseBinding?.proposalNonce).toBe('19');
      expect(ensurePreparedSigningPayload(stored).unpauseBinding).toEqual(
        stored.audit.unpauseBinding,
      );
      expect(() =>
        ensurePreparedSigningPayload({
          ...stored,
          audit: {
            ...stored.audit,
            unpauseBinding: {
              ...stored.audit.unpauseBinding!,
              incidentRef: `0x${'34'.repeat(32)}`,
            },
          },
        }),
      ).toThrow();
    } finally {
      h.server.close();
    }
  });

  it('denies expired approval but permits nonce-bound cancellation of an expired proposal', async () => {
    const h = await startGovernanceEvidenceServer(
      { ...proposal(), expiresAt: new Date(Date.now() - 1000).toISOString() },
      undefined,
    );
    try {
      expect((await prepare(h.baseUrl, 'unpause/proposal/approve', 'expired-approve')).status).toBe(
        409,
      );
      const result = await prepare(h.baseUrl, 'unpause/proposal/cancel', 'expired-cancel');
      expect(result.status).toBe(200);
      expect(result.body.data.signing.txRequest.data).toBe(
        contract.encodeFunctionData('cancelUnpauseProposal', ['19', '0x' + '1'.repeat(64)]),
      );
    } finally {
      h.server.close();
    }
  });
});
