import { Interface } from 'ethers';
import OrderEscrowV2Artifact from './abi/OrderEscrowV2.json';
import AgroasysEscrowArtifact from './abi/AgroasysEscrow.json';

export const contractInterface = new Interface(AgroasysEscrowArtifact.abi);

export const orderEscrowV2Interface = new Interface(OrderEscrowV2Artifact.abi);
