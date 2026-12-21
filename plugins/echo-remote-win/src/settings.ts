/** 插件设置：端口与是否随插件启用自动启动。 */
export const DEFAULT_PORT = 1987;
export const PORT_MIN = 1024;
export const PORT_MAX = 65535;

// 类型别名（而非 interface）才有隐式索引签名，写入 io / ui.state 的 JsonValue 才能接受。
export type RemoteSettings = {
  /** 局域网桥接程序的监听端口。 */
  port: number;
  /** 插件启用后自动开启局域网服务。 */
  autoStart: boolean;
};

// 自动启动默认关闭：装上插件不会自己开一个局域网都能连的服务，由用户在面板点「启动服务」。
export const DEFAULT_SETTINGS: RemoteSettings = { port: DEFAULT_PORT, autoStart: false };

/** 端口取整并夹进 1024..65535；不是有限数字时回退默认端口。 */
export function clampPort(value: unknown): number {
  const port = Math.round(Number(value));
  if (!Number.isFinite(port)) return DEFAULT_PORT;
  return Math.min(PORT_MAX, Math.max(PORT_MIN, port));
}

/** 归一化持久化的设置：缺字段、类型不对一律回退默认值。 */
export function normalizeSettings(value: unknown): RemoteSettings {
  const stored =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    port: clampPort(stored.port),
    autoStart: typeof stored.autoStart === 'boolean' ? stored.autoStart : false,
  };
}
