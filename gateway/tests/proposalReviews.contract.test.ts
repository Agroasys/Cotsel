/** SPDX-License-Identifier: Apache-2.0 */
import { startServer } from './support/governanceHistoryServer';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { hasOperation } from '../src/openapi/contract';
import type { SignerAuthorization } from '../src/core/authSessionClient';

const walletAddress = '0x' + '1'.repeat(40);
const binding: SignerAuthorization = {
  bindingId: 'binding-1',
  walletAddress,
  approvedBy: 'owner',
  approvedAt: new Date().toISOString(),
  ticketRef: null,
  notes: null,
  actionClass: 'governance',
  environment: 'staging',
};

test('reads current proposals for the exact signer and keeps unknown outcomes neutral', async () => {
  expect(hasOperation(loadOpenApiSpec(), 'get', '/governance/reviews')).toBe(true);
  const {
    server,
    baseUrl,
    governanceStatusService: reader,
    simulateApproval,
  } = await startServer('admin', [binding]);
  const read = (suffix: string) =>
    fetch(baseUrl + '/governance/reviews' + suffix, { headers: { Authorization: 'Bearer admin' } });
  const proposal = {
    proposalId: 7,
    approvalCount: 1,
    executed: false,
    expired: false,
    superseded: false,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    cancelled: false,
    etaSeconds: 1,
    proposer: '0x' + '2'.repeat(40),
    targetAddress: '0x' + '3'.repeat(40),
  };
  const lookup = jest.mocked(reader.getOracleProposalState).mockResolvedValue(proposal);
  const vote = jest.mocked(reader.hasApprovedOracleProposal).mockResolvedValue(false);
  try {
    const state = async (suffix = '?signer=' + walletAddress) =>
      (await (await read(suffix)).json()).data.items[0]?.state;
    expect(await state('')).toBe('pending');
    expect((await read('?signer=' + proposal.proposer)).status).toBe(403);
    simulateApproval.mockResolvedValueOnce(false);
    expect(await state()).toBe('pending');
    simulateApproval.mockRejectedValueOnce(new Error('RPC timeout'));
    expect(await state()).toBe('pending');
    expect(await state()).toBe('eligible');
    expect(simulateApproval).toHaveBeenCalledWith({ category: 'oracle', id: 7 }, walletAddress);
    expect(vote).toHaveBeenCalledWith(7, walletAddress);
    vote.mockResolvedValueOnce(true);
    expect(await state()).toBe('reviewed');
    lookup.mockResolvedValueOnce({ ...proposal, proposer: walletAddress });
    expect(await state()).toBe('proposer');
    lookup.mockResolvedValueOnce({ ...proposal, expiresAt: new Date(0).toISOString() });
    expect(await state()).toBe('expired');
    lookup.mockResolvedValueOnce({ ...proposal, approvalCount: 2 });
    expect(await state()).toBe('quorum');
    lookup.mockResolvedValueOnce({ ...proposal, superseded: true });
    expect((await (await read('')).json()).data).toMatchObject({ items: [], partial: false });
    lookup.mockResolvedValueOnce({ ...proposal, cancelled: true });
    expect((await (await read('')).json()).data).toMatchObject({ items: [], partial: true });
  } finally {
    server.close();
  }
});

test('offers a trade recovery only while its reconciliation evidence verifies', async () => {
  const { server, baseUrl, governanceStatusService, requireRecovery, simulateApproval } =
    await startServer('admin', [binding]);
  const reader = jest.mocked(governanceStatusService);
  reader.getGovernanceStatus.mockResolvedValue({
    ...(await reader.getGovernanceStatus()),
    hasActiveUnpauseProposal: true,
    activeOracleProposalIds: [],
  });
  reader.hasApprovedUnpause.mockResolvedValue(false);
  const proposal = {
    hasActiveProposal: true,
    superseded: false,
    proposalNonce: '9',
    proposalHash: '0x' + 'a'.repeat(64),
    clearanceCertificateHash: '0x' + '0'.repeat(64),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    approvalCount: 1,
    executed: false,
    proposer: '0x' + '2'.repeat(40),
    scope: 'TRADE' as const,
    tradeId: '42',
    incidentRef: '0x' + 'c'.repeat(64),
  };
  reader.getUnpauseProposalState.mockResolvedValue(proposal);
  const state = async () => {
    const response = await fetch(baseUrl + '/governance/reviews?signer=' + walletAddress, {
      headers: { Authorization: 'Bearer admin' },
    });
    return (await response.json()).data.items[0]?.state;
  };
  try {
    requireRecovery.mockRejectedValueOnce(new Error('drift is still open'));
    expect(await state()).toBe('pending');
    expect(await state()).toBe('eligible');
    expect(requireRecovery).toHaveBeenCalledWith({
      tradeId: '42',
      incidentRef: proposal.incidentRef,
    });
    expect(simulateApproval).toHaveBeenCalledWith(
      { category: 'unpause', nonce: '9', proposalHash: proposal.proposalHash },
      walletAddress,
    );
    requireRecovery.mockClear();
    reader.getUnpauseProposalState.mockResolvedValueOnce({ ...proposal, scope: 'GLOBAL' });
    expect(await state()).toBe('eligible');
    expect(requireRecovery).not.toHaveBeenCalled();
    reader.getUnpauseProposalState.mockResolvedValueOnce({ ...proposal, superseded: true });
    expect(await state()).toBeUndefined();
  } finally {
    server.close();
  }
});

test('pages the proposals eight at a time', async () => {
  const { server, baseUrl, governanceStatusService } = await startServer('admin');
  const reader = jest.mocked(governanceStatusService);
  reader.getGovernanceStatus.mockResolvedValue({
    ...(await reader.getGovernanceStatus()),
    activeOracleProposalIds: [],
    activeTreasuryPayoutReceiverProposalIds: Array.from({ length: 9 }, (_, id) => id),
  });
  reader.getTreasuryPayoutReceiverProposalState.mockImplementation(async (proposalId) => ({
    proposalId,
    approvalCount: 1,
    executed: false,
    cancelled: false,
    expired: false,
    superseded: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    etaSeconds: 1,
    targetAddress: '0x' + '3'.repeat(40),
  }));
  const page = async (offset: number) =>
    (
      await (
        await fetch(baseUrl + '/governance/reviews?offset=' + offset, {
          headers: { Authorization: 'Bearer admin' },
        })
      ).json()
    ).data;
  try {
    const first = await page(0);
    expect(first.items).toHaveLength(8);
    expect(first.nextOffset).toBe(8);
    const last = await page(8);
    expect(last).toMatchObject({
      nextOffset: null,
      items: [{ category: 'payout', reference: '8' }],
    });
  } finally {
    server.close();
  }
});
test('bounds review reads before authentication when the router runs without the edge', async () => {
  const { server, baseUrl } = await startServer('admin', []);
  try {
    const read = () => fetch(baseUrl + '/governance/reviews');
    for (let request = 0; request < 60; request++) {
      expect((await read()).status).toBe(401);
    }
    expect((await read()).status).toBe(429);
  } finally {
    server.close();
  }
});
