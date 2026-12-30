import {
  awaitOperation,
  type EchoPluginAudio,
  type EchoPluginContext,
  type EchoPluginOperation,
  type InstalledDspEngine,
} from 'echo:plugin-sdk';
import { ENGINE_META, type EngineMeta } from './engine-meta.ts';

export type { EngineMeta } from './engine-meta.ts';
export type InstalledEngine = { id: string; name: string; version: string };
export type InstallOutcome =
  { ok: true; engine: InstalledEngine } | { ok: false; code: string; text: string };
export type EnsureOutcome = 'skipped' | InstallOutcome;

export const FAILURE_TEXT: Record<string, string> = {
  PermissionDenied: '未获授权，引擎未安装；重新启用插件或重启宿主后会再次询问',
  Busy: '宿主正忙，本次未安装；稍后重新启用插件可再试',
  InstallFailed: '引擎安装失败',
  Unavailable: '宿主不支持音效引擎安装，请升级宿主',
};

/** KV 记录已成功安装的引擎版本：命中则跳过，避免每次启动都弹授权。 */
export const INSTALLED_KEY = 'installedEngineVersion';

/**
 * 无页面形态下用户关掉授权弹窗 = 拒绝：宿主取消码不保证（见
 * echo-remote-win/src/entry.ts 的同名处理），取消形拒绝统一按 PermissionDenied 呈现。
 */
function isCancelledRejection(error: unknown): boolean {
  const code = (error as { code?: string }).code ?? '';
  const message = error instanceof Error ? error.message : '';
  return /cancel/i.test(`${code} ${message}`);
}

export async function installEngine(
  audio: EchoPluginAudio,
  meta: EngineMeta,
  onOperation?: (operation: EchoPluginOperation<InstalledDspEngine>) => void,
): Promise<InstallOutcome> {
  try {
    const operation = audio.installDspEngine(meta.file, meta.sha256);
    if (!operation) return { ok: false, code: 'Unavailable', text: FAILURE_TEXT.Unavailable };
    onOperation?.(operation);
    const engine = await awaitOperation(operation);
    if (!engine) return { ok: false, code: 'Unavailable', text: '宿主未返回引擎信息' };
    return {
      ok: true,
      engine: { id: engine.id, name: engine.name, version: engine.version },
    };
  } catch (error) {
    if (isCancelledRejection(error))
      return { ok: false, code: 'PermissionDenied', text: FAILURE_TEXT.PermissionDenied };
    const code = (error as { code?: string }).code ?? 'Error';
    const detail = error instanceof Error && error.message ? `：${error.message}` : '';
    return { ok: false, code, text: `${FAILURE_TEXT[code] ?? '引擎安装失败'}${detail}` };
  }
}

let ctxRef: EchoPluginContext | null = null;

/**
 * 装载即检：KV 记录的版本与随包引擎一致就静默跳过；否则发起安装（宿主弹授权）。
 * 全程不抛：结果只以 toast 呈现，成功才写 KV——拒绝/失败不记录，下次激活再问。
 */
export async function ensureEngine(ctx: EchoPluginContext): Promise<EnsureOutcome> {
  const stored = await awaitOperation(ctx.io.readValue(INSTALLED_KEY)).catch(() => undefined);
  if (stored === ENGINE_META.engineVersion) return 'skipped';
  const outcome = await installEngine(ctx.audio, ENGINE_META);
  // 中途停用/重建实例后不再落 KV 与 toast（判据同旧装配层：还是当前激活的那份 ctx）
  if (ctxRef !== ctx || !ctx.active) return outcome;
  if (outcome.ok) {
    awaitOperation(ctx.io.writeValue(INSTALLED_KEY, ENGINE_META.engineVersion)).catch(() => {});
    ctx.toast.success(
      `引擎已安装：${outcome.engine.name} ${outcome.engine.version}。到右下角「音效-音效引擎」启用引擎即可使用`,
    );
  } else ctx.toast.warning(outcome.text);
  return outcome;
}

export function activate(ctx: EchoPluginContext): void {
  ctxRef = ctx;
  // 绝不挂 activate 的 promise：宿主对生命周期 promise 只给 5 秒
  // （PluginRuntimeActivation.cpp:20-34），等授权弹窗必然超时把插件判成 Failed。
  ensureEngine(ctx).catch(() => {});
}

export function deactivate(): void {
  ctxRef = null;
}
