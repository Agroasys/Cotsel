/**
 * SPDX-License-Identifier: Apache-2.0
 */
import { AdminSDK } from '../src/modules/adminSDK';
import { ethers } from 'ethers';
import { TEST_CONFIG, assertRequiredEnv, getAdminSigner, hasRequiredEnv } from './setup';

const describeIntegration = hasRequiredEnv ? describe : describe.skip;

describeIntegration('AdminSDK integration smoke', () => {
  let adminSDK: AdminSDK;
  let adminSigner1: ethers.Signer;
  let adminSigner2: ethers.Signer;

  beforeAll(() => {
    assertRequiredEnv();
    adminSDK = new AdminSDK(TEST_CONFIG);
    adminSigner1 = getAdminSigner(1);
    adminSigner2 = getAdminSigner(2);
  });

  test('should verify admin status', async () => {
    const adminAddress1 = await adminSigner1.getAddress();
    const isAdmin1 = await adminSDK.isAdmin(adminAddress1);

    const adminAddress2 = await adminSigner2.getAddress();
    const isAdmin2 = await adminSDK.isAdmin(adminAddress2);

    expect(isAdmin1).toBe(true);
    expect(isAdmin2).toBe(true);
  });
});
