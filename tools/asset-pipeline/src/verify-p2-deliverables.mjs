import { verifyCullerCacheAndBehavior } from './verify-p2-culler.mjs';
import { verifyGlbDeliverables } from './verify-p2-glb.mjs';

await verifyGlbDeliverables();
await verifyCullerCacheAndBehavior();
