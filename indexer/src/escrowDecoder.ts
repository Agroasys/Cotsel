import { createHash } from 'node:crypto';
import { Interface } from 'ethers';
import { contractInterface, orderEscrowV2Interface } from './abi';
import type { IndexerConfig } from './config';
import {
  ESCROW_ABI_FINGERPRINT,
  ORDER_ESCROW_V2_ABI_FINGERPRINT,
  DEMO_ESCROW_ADDRESS,
} from './preflight';

// The staging demo predates the two reference events. Pin the complete event
// layouts from 7904a777 as well as the signatures to catch indexed-field drift.
const demoCodehash = '0x5c6f72dcf74784a049417937f20cc633ee5c2bb804a460ecf0fc6483bb3b0ff7';
const demoLayouts = '4d00364fdea63d2937e31c73eed972c8bb14e886250a5d3a1a40a976b7c2719e';

export function selectEscrowDecoder(config: IndexerConfig) {
  if (config.contractAddress.toLowerCase() !== DEMO_ESCROW_ADDRESS) {
    if (config.protocolVersion === 'order_v2')
      return { decoder: orderEscrowV2Interface, fingerprint: ORDER_ESCROW_V2_ABI_FINGERPRINT };
    return { decoder: contractInterface, fingerprint: ESCROW_ABI_FINGERPRINT };
  }
  if (
    config.protocolVersion === 'order_v2' ||
    config.cotselEnvironment !== 'staging' ||
    config.chainId !== 84532 ||
    config.startBlock !== 53907534 ||
    !config.verifyStartBlockCode ||
    config.expectedContractCodehash?.toLowerCase() !== demoCodehash
  )
    throw new Error('Invalid deployment identity for the Base Sepolia demo');

  const events = contractInterface.fragments.filter(
    (event) =>
      event.type === 'event' &&
      !['UnpauseProposalBound(uint256,bytes32)', 'TreasurySweepExecuted(bytes32)'].includes(
        event.format('sighash'),
      ),
  );
  const decoder = new Interface(events);
  const layouts = createHash('sha256').update(decoder.formatJson()).digest('hex');
  const signatures = events.map((event) => event.format('sighash')).sort();
  const fingerprint = createHash('sha256').update(signatures.join('\n')).digest('hex');
  if (layouts !== demoLayouts || fingerprint !== config.expectedAbiFingerprint) {
    throw new Error('Base Sepolia demo event layout or ABI fingerprint drift');
  }
  return { decoder, fingerprint };
}
