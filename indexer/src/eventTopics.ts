import { EventFragment, id as keccakId, type Interface } from 'ethers';
import { contractInterface, orderEscrowV2Interface } from './abi';

const eventSignatures = (abi: Interface) =>
  abi.fragments
    .filter((fragment): fragment is EventFragment => fragment.type === 'event')
    .map((fragment) => fragment.format('sighash'))
    .sort();

export const ESCROW_EVENT_SIGNATURES = eventSignatures(contractInterface);
export const ORDER_ESCROW_V2_EVENT_SIGNATURES = eventSignatures(orderEscrowV2Interface);

export const ESCROW_EVENT_TOPICS = ESCROW_EVENT_SIGNATURES.map((signature) => keccakId(signature));
export const ORDER_ESCROW_V2_EVENT_TOPICS = ORDER_ESCROW_V2_EVENT_SIGNATURES.map((signature) =>
  keccakId(signature),
);
