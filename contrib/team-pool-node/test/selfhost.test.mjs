// 契约套件 × 自托管版服务。与 reference.test.mjs 成对：两边全绿即行为对齐。
// 单跑：node --test contrib/team-pool-node/test/selfhost.test.mjs
import { createSelfhostPool } from './selfhost.mjs';
import { runContractSuite, runPeriodIsolationSuite } from './contract.mjs';

runContractSuite('selfhost', createSelfhostPool);
runPeriodIsolationSuite('selfhost', createSelfhostPool);
