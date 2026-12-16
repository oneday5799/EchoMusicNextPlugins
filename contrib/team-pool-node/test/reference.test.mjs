// 契约套件 × Cloudflare 版参照实现。
// 单跑：node --test contrib/team-pool-node/test/reference.test.mjs
import { createReferencePool } from './reference.mjs';
import { runContractSuite, runPeriodIsolationSuite } from './contract.mjs';

runContractSuite('reference', createReferencePool);
runPeriodIsolationSuite('reference', createReferencePool);
