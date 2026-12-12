const mockHandle = jest.fn();
jest.mock('@aws-sdk/client-kms', () => {
  const actual = jest.requireActual('@aws-sdk/client-kms');
  return {
    ...actual,
    KMSClient: jest.fn().mockImplementation(
      (options) =>
        new actual.KMSClient({
          ...options,
          region: 'us-east-1',
          credentials: { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' },
          requestHandler: { handle: mockHandle },
        }),
    ),
  };
});
import { createAwsKmsSigningClient } from './aws-kms-signer';

test('a lost KMS response never causes another automatic signing request', async () => {
  mockHandle.mockRejectedValue(
    Object.assign(new Error('fixture response lost'), { name: 'TimeoutError' }),
  );
  await expect(
    createAwsKmsSigningClient().signDigest('fixture-key', new Uint8Array(32)),
  ).rejects.toThrow('fixture response lost');
  expect(mockHandle).toHaveBeenCalledTimes(1);
});
