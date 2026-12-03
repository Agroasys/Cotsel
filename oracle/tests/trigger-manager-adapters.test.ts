import type { Notifier } from '@agroasys/notifications';
import { notifyTerminalStatus } from '../src/core/trigger-manager-adapters';
import { TriggerStatus, type Trigger } from '../src/types/trigger';

describe('trigger manager notification adapter', () => {
  it('preserves the terminal failure notification envelope', async () => {
    const notify = jest.fn().mockResolvedValue(undefined);
    const notifier = { notify } as unknown as Notifier;
    const trigger = {
      trade_id: 'trade-1',
      trigger_type: 'RELEASE',
      request_id: 'request-1',
      tx_hash: '0xabc',
    } as unknown as Trigger;

    await notifyTerminalStatus(
      notifier,
      5,
      trigger,
      'action-1',
      TriggerStatus.TERMINAL_FAILURE,
      'submission failed',
      3,
    );

    expect(notify).toHaveBeenCalledWith({
      source: 'oracle',
      type: 'ORACLE_TRIGGER_TERMINAL_FAILURE',
      severity: 'critical',
      dedupKey: `oracle:${TriggerStatus.TERMINAL_FAILURE}:action-1`,
      message: 'submission failed',
      correlation: {
        tradeId: 'trade-1',
        actionKey: 'action-1',
        requestId: 'request-1',
        txHash: '0xabc',
      },
      metadata: {
        triggerType: 'RELEASE',
        status: TriggerStatus.TERMINAL_FAILURE,
        attempt: 3,
        maxAttempts: 5,
      },
    });
  });

  it('does not emit when notifications are disabled', async () => {
    await expect(
      notifyTerminalStatus(
        undefined,
        5,
        {} as Trigger,
        'action-1',
        TriggerStatus.TERMINAL_FAILURE,
        'failed',
        1,
      ),
    ).resolves.toBeUndefined();
  });
});
