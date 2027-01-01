/** SPDX-License-Identifier: Apache-2.0 */
import { startServer } from './support/governanceHistoryServer';
import { loadOpenApiSpec } from '../src/openapi/spec';
import { hasOperation } from '../src/openapi/contract';
import type { SignerAuthorization } from '../src/core/authSessionClient';

test('reads current proposals for the exact signer and keeps unknown outcomes neutral', async () => {
  expect(hasOperation(loadOpenApiSpec(), 'get', '/governance/reviews')).toBe(true);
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
    lookup.mockResolvedValueOnce({ ...proposal, cancelled: true });
    expect((await (await read('')).json()).data).toMatchObject({ items: [], partial: true });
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
