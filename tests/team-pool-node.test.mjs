// 码池自托管版（contrib/team-pool-node）测试入口，供仓库根 npm test 收录。
// - reference.test.mjs：契约套件 × Cloudflare 版参照实现（oracle）
// - selfhost.test.mjs：同一套契约套件 × 本版服务（二者全绿 = 行为对齐）
// - db.test.mjs / config.test.mjs：存储层与配置装配冒烟
// - access.test.mjs / http.test.mjs：本版独有防线与真实 HTTP 往返
import '../contrib/team-pool-node/test/reference.test.mjs';
import '../contrib/team-pool-node/test/selfhost.test.mjs';
import '../contrib/team-pool-node/test/db.test.mjs';
import '../contrib/team-pool-node/test/config.test.mjs';
import '../contrib/team-pool-node/test/access.test.mjs';
import '../contrib/team-pool-node/test/http.test.mjs';
import '../contrib/team-pool-node/test/resilience.test.mjs';
