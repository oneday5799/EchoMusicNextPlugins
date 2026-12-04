// 可控时钟：码池的正确性几乎全挂在墙钟上（租约 TTL 120s、确认窗口 600s、冷却
// 10min/24h、staleness 6h、保留 30d），用例不可能靠真实等待推进。
// worker.js 只用到 Date.now() 与 new Date()（小时桶、*_iso），两者一并接管。
export function createClock(start) {
  const RealDate = Date;
  const origin = start ?? RealDate.now();
  let current = origin;

  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(current);
      else super(...args);
    }

    static now() {
      return current;
    }
  }

  let installed = false;
  return {
    get now() {
      return current;
    },
    iso() {
      return new FakeDate(current).toISOString();
    },
    install() {
      if (!installed) {
        globalThis.Date = FakeDate;
        installed = true;
      }
      return current;
    },
    restore() {
      if (installed) {
        globalThis.Date = RealDate;
        installed = false;
      }
    },
    advance(ms) {
      current += ms;
      return current;
    },
  };
}
