import { HELD_ORDER_EXECUTION } from '@agroasys/sdk';
import { startOracle } from './bootstrap';

// Order escrow V2 stays held in every deployment. Only a reviewed code change can replace this gate.
void startOracle(HELD_ORDER_EXECUTION);
