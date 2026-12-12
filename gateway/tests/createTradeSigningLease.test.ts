/** SPDX-License-Identifier: Apache-2.0 */
import { maintainCreateTradeSigningLease } from '../src/core/createTradeSigningLease';
import type { CreateTradeCommandClaim } from '../src/core/createTradeCommandStore';

const claim = { commandId: 'fixture', token: 'owner', generation: '1' } as CreateTradeCommandClaim;

describe('signing lease maintenance', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('does not overlap renewals and drains an outstanding renewal on shutdown', async () => {
    let finish!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const renewSigning = jest.fn(() => pending);
    const lease = maintainCreateTradeSigningLease(
      { renewSigning, leaseHeartbeatIntervalMs: 100 },
      claim,
    );
    await jest.advanceTimersByTimeAsync(1_000);
    expect(renewSigning).toHaveBeenCalledTimes(1);
    expect(renewSigning).toHaveBeenCalledWith(claim);
    let stopped = false;
    const stopping = lease.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish(true);
    await stopping;
    await jest.advanceTimersByTimeAsync(1_000);
    expect(renewSigning).toHaveBeenCalledTimes(1);
    lease.assertActive();
  });

  test('a refused renewal permanently fences the old owner without another renewal attempt', async () => {
    const renewSigning = jest.fn(async () => false);
    const lease = maintainCreateTradeSigningLease(
      { renewSigning, leaseHeartbeatIntervalMs: 100 },
      claim,
    );
    await jest.advanceTimersByTimeAsync(1_000);
    expect(renewSigning).toHaveBeenCalledTimes(1);
    expect(() => lease.assertActive()).toThrow('Signing lease is no longer authoritative');
    await lease.stop();
  });
});
