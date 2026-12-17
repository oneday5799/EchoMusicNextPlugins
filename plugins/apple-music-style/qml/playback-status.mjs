/**
 * 播放页状态推导（纯数据，Node 可单测；Skin.qml / LyricFlow.qml 经 QML ES
 * module 导入）。
 *
 * 输入是 SDK 快照与只读行模型的原始形状，输出是可直接绑定的派生值。文案的
 * qsTr 映射留在 QML 侧（本模块在 Node 下没有翻译上下文），这里只给文案键。
 * 各函数逐项对照宿主同名实现，宿主改口径时在此同步。
 */

/**
 * 收藏按钮状态，对照宿主 PlaybackLibraryActions::favoriteEnabled/favoriteText。
 *
 * @param {object} [snapshot] player.snapshot；缺字段按「可用、已知、空闲」处理
 * @returns {{
 *   available: boolean, known: boolean, loading: boolean, busy: boolean,
 *   enabled: boolean,
 *   kind: 'unavailable'|'loading'|'saving'|'error'|'remove'|'add'
 * }}
 *   enabled 对照宿主 favoriteEnabled（曲目可用且无读写进行中）；kind 是文案键：
 *   不支持 → 读取中 → 保存中 → 出错（仅插件来源曲目取 favoriteError：宿主
 *   custom() = 无 hash 且有 plugin_source，即快照 track.sourceId）→ 取消收藏 /
 *   收藏。
 */
export function favoriteState(snapshot) {
  const s = snapshot || {};
  const track = s.track || {};
  const available = s.favoriteAvailable !== false;
  const known = s.favoriteKnown !== false;
  const loading = s.favoriteLoading === true;
  const busy = loading || s.favoriteBusy === true;
  let kind = s.favorite ? 'remove' : 'add';
  if (!available) kind = 'unavailable';
  else if (loading) kind = 'loading';
  else if (busy) kind = 'saving';
  else if (!filled(track.hash) && filled(track.sourceId) && s.favoriteError) kind = 'error';
  return {
    available: available,
    known: known,
    loading: loading,
    busy: busy,
    enabled: available && !busy,
    kind: kind,
  };
}

function filled(value) {
  return String(value == null ? '' : value).length > 0;
}

/**
 * 直播徽标状态位，对照宿主 PlaybackLiveStatus.status。
 *
 * @param {object} [snapshot] player.snapshot；clock 子映射缺省时回退顶层同名字段
 * @returns {'error'|'buffering'|'normal'}
 */
export function liveStatus(snapshot) {
  const s = snapshot || {};
  const clock = s.clock || {};
  if (clock.displayState === 'error' || s.displayState === 'error') return 'error';
  if (s.loading === true || clock.busyReason === 'buffering' || s.busyReason === 'buffering')
    return 'buffering';
  return 'normal';
}

function appendLine(parts, value) {
  const text = String(value == null ? '' : value);
  if (text.trim().length > 0) parts.push(text);
}

/**
 * 进度条悬停预览的歌词片段，对照宿主 LyricModel::previewTextAt。
 *
 * 取「起始时间 ≤ 目标时间」的最后一行，即视图判定的当前行（宿主对被过滤行
 * 向前回溯到最近可见行；本皮肤的行集合在收集阶段已剔除过滤行，结果一致）。
 * 正文 → 音译 → 翻译按用户开关拼接，空白段跳过，换行连接。
 *
 * @param {Array<object>|null} lines 歌词行（startTime 升序，含 startTime/text/
 *   romanization/translation）；null = 纯时间轴或无歌词（宿主 !scrollable）
 * @param {number} positionMs 目标时间（媒体时间，已含偏移）
 * @param {boolean} [wantTranslation] 是否附翻译
 * @param {boolean} [wantRomanization] 是否附音译
 * @returns {string} 无命中返回空串
 */
export function lyricPreviewText(lines, positionMs, wantTranslation, wantRomanization) {
  if (!lines || !Number.isFinite(positionMs)) return '';
  let line = null;
  for (let i = 0; i < lines.length; ++i) {
    const candidate = lines[i];
    if (candidate && Number(candidate.startTime) <= positionMs) line = candidate;
  }
  if (!line) return '';
  const parts = [];
  appendLine(parts, line.text);
  if (wantRomanization) appendLine(parts, line.romanization);
  if (wantTranslation) appendLine(parts, line.translation);
  return parts.join('\n');
}

function unit(value) {
  const ratio = Number(value);
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : NaN;
}

/**
 * 高潮标记行 → 进度轨道刻度位置，对照宿主 EchoSlider 的 markers 绘制规则。
 *
 * 每行 {start, end} 为 0..1 比例，start === end 表示一个点：起点必出一枚，
 * 有跨度（end > start）时止点再出一枚。比例钳到 [0, 1]；起点非有限值的行
 * 整行丢弃，止点非有限值或倒挂（end < start）时按点处理。
 *
 * @param {Array<object>} rows player.climax.row(i) 的结果
 * @returns {number[]} 刻度比例（行序：各行起点后接其止点）
 */
export function climaxTicks(rows) {
  const ticks = [];
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; ++i) {
    const row = list[i] || {};
    const start = unit(row.start);
    if (!Number.isFinite(start)) continue;
    ticks.push(start);
    const end = unit(row.end);
    if (Number.isFinite(end) && end > start) ticks.push(end);
  }
  return ticks;
}
