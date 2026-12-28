import type { Request, Response } from 'express';
import { OracleController } from '../src/api/controller';
import type { TriggerManager } from '../src/core/trigger-manager';
import { listTriggers } from '../src/database/queries';
import { TriggerStatus, TriggerType } from '../src/types/trigger';
import { fundedBindingFixture } from './helpers/fundedBinding';

jest.mock('../src/database/queries', () => ({ listTriggers: jest.fn() }));

function response() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}

describe('What an operator review needs from the Oracle', () => {
  const executeTrigger = jest.fn();
  const controller = new OracleController({ executeTrigger } as unknown as TriggerManager);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads back the instruction, the rejection reason and whether a dispatch started', async () => {
    const at = new Date('2026-12-28T08:00:00.000Z');
    const fundedBinding = fundedBindingFixture(TriggerType.RELEASE_STAGE_1);
    (listTriggers as jest.Mock).mockResolvedValue([
      {
        id: 7,
        status: TriggerStatus.REJECTED,
        created_at: at,
        updated_at: at,
        rejected_at: at,
        rejection_reason: 'Duplicate request',
        dispatch_started_at: at,
        funded_binding: fundedBinding,
      },
    ]);
    const res = response();

    await controller.listTriggers(
      { query: { tradeId: '1', limit: '11', offset: '10' } } as unknown as Request,
      res as unknown as Response,
    );

    expect(listTriggers).toHaveBeenCalledWith({ tradeId: '1', limit: 11, offset: 10 });
    expect(res.json.mock.calls[0][0].data.items[0]).toMatchObject({
      rejectionReason: 'Duplicate request',
      dispatchStartedAt: at.toISOString(),
      fundedBinding,
    });
  });

  it('refuses an offset that is not a whole number', async () => {
    const res = response();
    await controller.listTriggers(
      { query: { offset: '-1' } } as unknown as Request,
      res as unknown as Response,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(listTriggers).not.toHaveBeenCalled();
  });

  it('passes the reviewed trigger to the re-drive', async () => {
    executeTrigger.mockResolvedValue({ status: TriggerStatus.SUBMITTED });
    await controller.redriveTrigger(
      {
        body: {
          tradeId: '1',
          requestId: 'r',
          triggerType: 'RELEASE_STAGE_1',
          expectedIdempotencyKey: 'RELEASE_STAGE_1:1:r1',
        },
      } as Request,
      response() as unknown as Response,
    );
    expect(executeTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ isRedrive: true, expectedIdempotencyKey: 'RELEASE_STAGE_1:1:r1' }),
    );
  });
});
