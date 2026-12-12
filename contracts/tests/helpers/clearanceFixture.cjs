/** SPDX-License-Identifier: Apache-2.0 */
const { ethers } = require('hardhat');
// Fixture values only. Deployment configuration must supply separately reviewed policy.
const policy = [3600, 600, ethers.id('fixture-only-clearance-policy')];
async function fixture({ fund = false, customPolicy = policy, artifact } = {}) {
  const [deployer, oracle, treasury, relayer, first, second, third, buyer, supplier, outsider] =
    await ethers.getSigners();
  const token = await (await ethers.getContractFactory('MockUSDC')).deploy();
  const factory = artifact
    ? new ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer)
    : await ethers.getContractFactory('AgroasysEscrow');
  const args = [
    await token.getAddress(),
    oracle.address,
    treasury.address,
    relayer.address,
    [first.address, second.address, third.address],
    2,
  ];
  // Allows the same behavioural regression to run against the retained six-argument baseline.
  if (factory.interface.deploy.inputs.length === 7) args.push(customPolicy);
  const escrow = await factory.deploy(...args);
  if (fund) {
    const deadline = BigInt((await ethers.provider.getBlock('latest')).timestamp + 7200);
    const params = {
      buyer: buyer.address,
      supplier: supplier.address,
      totalAmount: 105504000000n,
      logisticsAmount: 5000000000n,
      platformFeesAmount: 1004000000n,
      supplierFirstTranche: 59500000000n,
      supplierSecondTranche: 40000000000n,
      ricardianHash: ethers.id('fixture-reviewed-terms'),
      nonce: 0n,
      deadline,
    };
    await token.mint(buyer.address, params.totalAmount);
    const domain = {
      name: 'AgroasysEscrow',
      version: '1',
      chainId: 31337,
      verifyingContract: await escrow.getAddress(),
    };
    const types = Object.entries(params).map(([name]) => ({
      name,
      type: ['buyer', 'supplier'].includes(name)
        ? 'address'
        : name === 'ricardianHash'
          ? 'bytes32'
          : 'uint256',
    }));
    const signature = await buyer.signTypedData(
      domain,
      { CreateTradeAuthorization: types },
      params,
    );
    const receive = {
      from: buyer.address,
      to: await escrow.getAddress(),
      value: params.totalAmount,
      validAfter: 0n,
      validBefore: deadline,
      nonce: ethers.id('fixture-funding-receive'),
    };
    const received = ethers.Signature.from(
      await buyer.signTypedData(
        {
          name: 'Mock USDC',
          version: '2',
          chainId: 31337,
          verifyingContract: await token.getAddress(),
        },
        {
          ReceiveWithAuthorization: Object.entries(receive).map(([name]) => ({
            name,
            type: ['from', 'to'].includes(name)
              ? 'address'
              : name === 'nonce'
                ? 'bytes32'
                : 'uint256',
          })),
        },
        receive,
      ),
    );
    await escrow
      .connect(relayer)
      .createTradeWithAuthorization(...Object.values(params), signature, {
        validAfter: 0n,
        validBefore: deadline,
        nonce: receive.nonce,
        v: received.v,
        r: received.r,
        s: received.s,
      });
  }
  const registry = escrow.recoveryRegistry
    ? await ethers.getContractAt('EscrowRecoveryRegistry', await escrow.recoveryRegistry())
    : null;
  return {
    escrow,
    registry,
    token,
    deployer,
    oracle,
    treasury,
    relayer,
    first,
    second,
    third,
    buyer,
    supplier,
    outsider,
    policy: customPolicy,
  };
}
async function certificate(f, changes = {}) {
  const protection = await f.registry.protection(2, 0);
  const now = BigInt((await ethers.provider.getBlock('latest')).timestamp);
  return {
    chainId: 31337n,
    escrowAddress: await f.escrow.getAddress(),
    scope: 2,
    tradeId: 0n,
    episode: protection.episode,
    protectionGeneration: protection.generation,
    incidentCommitment: protection.incidentCommitment,
    evidenceDigest: ethers.id('fixture-evidence-complete'),
    verificationPolicyDigest: f.policy[2],
    observedAt: now,
    expiresAt: now + 300n,
    proposalNonce: (await f.registry.proposalNonce()) + 1n,
    governanceEpoch: await f.escrow.governanceEpoch(),
    ...changes,
  };
}
const certificateTuple =
  'tuple(uint256 chainId,address escrowAddress,uint8 scope,uint256 tradeId,uint256 episode,uint256 protectionGeneration,bytes32 incidentCommitment,bytes32 evidenceDigest,bytes32 verificationPolicyDigest,uint48 observedAt,uint48 expiresAt,uint256 proposalNonce,uint256 governanceEpoch)';
const encodeCertificate = (value) =>
  ethers.AbiCoder.defaultAbiCoder().encode([certificateTuple], [value]);
module.exports = { fixture, certificate, policy, encodeCertificate, certificateTuple };
