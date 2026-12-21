/**
 * 「快捷开关」的纯决策逻辑：把宿主 `ctx.pluginManagement` 的目录行整理成弹窗可读视图。
 * 字段严格对齐 InstalledPlugin 契约，宿主附带的其他信息（路径、入口等）一律丢弃。
 */
import { toArray, trimText } from './settings.ts';

export interface QuickRow {
  readonly installationId: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly state: string;
  readonly canToggle: boolean;
  readonly reason: string;
}

export interface QuickRowView {
  readonly installationId: string;
  readonly name: string;
  readonly version: string;
  /** 已保存的启用偏好：弹窗里的开关绑定它，而不是运行状态。 */
  readonly enabled: boolean;
  readonly active: boolean;
  readonly toggleable: boolean;
  readonly hint: string;
}

export const normalizeQuickRows = (value: unknown): QuickRow[] => {
  const result: QuickRow[] = [];
  for (const entry of toArray<unknown>(value)) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const installationId = trimText(row.installationId);
    if (!installationId) continue;
    const id = trimText(row.id);
    const next: QuickRow = {
      installationId,
      id,
      name: trimText(row.name) || id || installationId,
      version: trimText(row.version),
      enabled: row.enabled === true,
      state: trimText(row.state),
      canToggle: row.canToggle === true,
      reason: trimText(row.reason),
    };
    const index = result.findIndex((item) => item.installationId === installationId);
    if (index >= 0) result[index] = next;
    else result.push(next);
  }
  return result;
};

/** 写入回执里只有单行，按 installationId 合并回当前目录；无效回执保持原目录。 */
export const mergeQuickRow = (rows: readonly QuickRow[], next: unknown): QuickRow[] => {
  const [merged] = normalizeQuickRows([next]);
  if (!merged) return [...rows];
  return normalizeQuickRows([...rows, merged]);
};

const STATE_LABELS: Record<string, string> = {
  Discovered: '未加载',
  Disabled: '已停用',
  Activating: '加载中',
  Active: '运行中',
  Deactivating: '停用中',
  Failed: '加载失败',
  Invalid: '插件无效',
  Incompatible: '不兼容',
  Blocked: '依赖阻塞',
};

/** 针对这一行、且会持续到用户去宿主处理的拒绝原因。 */
const PERSISTENT_REASONS: Record<string, string> = {
  SelfTarget: '这是本插件，请在宿主管理页操作',
  CallerDependency: '停用会影响本插件，请在宿主管理页操作',
  Incompatible: '与当前宿主不兼容',
  SafeMode: '安全模式下不能切换',
};

/**
 * 副标题：在途写入的行只说「正在保存」，其余按「这一行自己的原因 → 运行状态」取。
 * `Busy` 不在此列——宿主用它覆盖两种情况（整张目录的写入锁、这一行自己的退役或变更在途，
 * PluginRuntimeManagement.cpp:72），行数据分不出是哪一种，念出来只会让每行看起来都坏了；
 * 写入被拒时仍由 quickErrorMessage 单独提示。
 */
const rowHint = (row: QuickRow, pending: string): string => {
  if (pending && row.installationId === pending) return '正在保存…';
  return PERSISTENT_REASONS[row.reason] ?? STATE_LABELS[row.state] ?? row.state;
};

export const quickRowViews = (rows: readonly QuickRow[], pending = ''): QuickRowView[] =>
  rows.map((row) => ({
    installationId: row.installationId,
    name: row.name,
    version: row.version,
    enabled: row.enabled,
    active: row.state === 'Active',
    toggleable: row.canToggle,
    hint: rowHint(row, pending),
  }));

const ERROR_MESSAGES: Record<string, string> = {
  SelfTarget: '不能在插件里切换本插件',
  CallerDependency: '停用会影响本插件，请在宿主管理页操作',
  CallerConflict: '该插件与本插件相互依赖，请在宿主管理页操作',
  Busy: '宿主正忙，请稍后再试',
  SafeMode: '安全模式下不能切换插件',
  Incompatible: '插件与当前宿主不兼容',
  NotFound: '插件已被移除，请重新打开列表',
  TargetChanged: '插件已变化，请重新打开列表',
  PermissionDenied: '未获得宿主授权，无法切换插件',
  CapabilityDenied: '未获得宿主授权，无法切换插件',
  InvalidArgument: '切换参数无效',
  StorageError: '宿主保存失败，请稍后重试',
  Unavailable: '宿主服务暂不可用，请稍后重试',
  Canceled: '已取消切换',
};

/** 宿主拒绝原因 → 面向用户的说明；未知原因不暴露原始码。 */
export const quickErrorMessage = (code: unknown): string =>
  (typeof code === 'string' && ERROR_MESSAGES[code]) || '切换失败';
