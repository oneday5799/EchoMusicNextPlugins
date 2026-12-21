import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { register } from 'node:module';

register('./miaomiao-test-hooks.mjs', new URL('./helpers/', import.meta.url));

const { activate, deactivate } = await import('../plugins/miaomiao-tools/src/entry.ts');
const { VIP_CACHE_TTL_MS, experienceMessage } =
  await import('../plugins/miaomiao-tools/src/settings.ts');

const operation = (result = undefined) => ({ state: 2, result });

// 宿主只认这些名字，多余的一律当成无效注册（EchoPluginUiParts.cpp:381、EchoUiPartRegistry.cpp:644）。
// 观察组清单与宿主一一对应：EchoPluginUiParts.cpp:381-392 的字符串比较链 + 'event'。
const PART_CHANGE_GROUPS = [
  'event',
  'state',
  'scrollPosition',
  'scrollAtBottom',
  'modelContext',
  'geometry',
  'localSize',
  'visible',
  'visuals',
  'palette',
  'structure',
];
// 选择器校验照抄宿主 EchoUiPartRegistry::validSelector()（EchoUiPartRegistry.cpp:614-661）：
// 光有键名白名单不够——标量必须是字符串、`*` 只允许出现在 role、state/parentOf/ancestor
// 各有形状限制，而且 observeChanges 与 contribute 走的是同一个校验（:607）。
const SELECTOR_SCALAR_KEYS = [
  'id',
  'role',
  'key',
  'surface',
  'window',
  'parentId',
  'owner',
  'address',
  'scope',
  'resourceKey',
];

function validSelector(selector, depth = 0) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) return false;
  if (depth > 8) return false;
  for (const [key, value] of Object.entries(selector)) {
    if (key === 'state') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const fields = Object.entries(value);
      if (fields.length > 32) return false;
      for (const [name, field] of fields) {
        if (!name || name.length > 128) return false;
        if (!['boolean', 'number', 'string'].includes(typeof field)) return false;
        if (typeof field === 'number' && !Number.isFinite(field)) return false;
        if (typeof field === 'string' && field.length > 1024) return false;
      }
      continue;
    }
    if (key === 'parentOf' || key === 'ancestor') {
      if (!validSelector(value, depth + 1)) return false;
      continue;
    }
    if (!SELECTOR_SCALAR_KEYS.includes(key)) return false;
    if (typeof value !== 'string') return false;
    if (value.length > (key === 'address' || key === 'scope' ? 8192 : 1024)) return false;
    if (key !== 'role' && value.includes('*')) return false;
    if (
      key === 'role' &&
      value.includes('*') &&
      value !== '*' &&
      (!value.endsWith('.*') || value.split('*').length !== 2)
    )
      return false;
  }
  return true;
}
// packages/sdk/index.d.ts:344 的 PlaybackEvent。
const PLAYER_EVENTS = [
  'climaxchange',
  'favoritechange',
  'trackchange',
  'statechange',
  'play',
  'pause',
  'ended',
  'seek',
  'error',
  'timeupdate',
  'clock',
];

function makeSignal() {
  const listeners = new Set();
  return {
    connect(callback) {
      listeners.add(callback);
    },
    disconnect(callback) {
      listeners.delete(callback);
    },
    emit(...args) {
      for (const listener of [...listeners]) listener(...args);
    },
    get size() {
      return listeners.size;
    },
  };
}

// 宿主对注册 id 有字符集与长度限制，不合规直接 nullptr（EchoPluginContext.cpp:209）。
// 桩里每个 key 都是「kind:id」，冒号是桩自己的前缀，校验冒号之后的真实 id。
const REGISTRATION_ID = /^[a-zA-Z0-9_.-]{1,128}$/;

function makeRegistration(key, activeRegistrationIds = null) {
  const id = String(key).slice(String(key).indexOf(':') + 1);
  if (!REGISTRATION_ID.test(id)) return null;
  // 与宿主有意不同：宿主对重复 id 是「后一个顶掉前一个」（EchoPluginContext.cpp:220-230 先插入新租约
  // 再 dispose 旧的），桩把两个都留在 activeRegistrationIds 里，于是重复注册在测试里比真机更容易被发现。
  // 别把它改成宿主行为——syncSlot 的去重就是靠这条偏严的闸守住的。
  const handle = {
    key,
    revision: '1',
    active: true,
    activeChanged: makeSignal(),
    dispose() {
      if (!handle.active) return;
      handle.active = false;
      handle.activeChanged.emit();
      if (activeRegistrationIds) activeRegistrationIds.delete(key);
    },
  };
  if (activeRegistrationIds) activeRegistrationIds.add(key);
  return handle;
}

async function makeHarness(stored = {}, options = {}) {
  deactivate();

  const commands = new Map();
  const contributions = [];
  const partsObservations = [];
  const playerRegistrations = [];
  const audioSourceRegistrations = [];
  const titlebarActions = [];
  const dialogRequests = [];
  const dialogHandles = [];
  const settingsRequests = [];
  const quickObservers = [];
  const quickWrites = [];
  const disposers = [];
  const toasts = [];
  const playerActions = [];
  const playerCalls = [];
  const activeRegistrationIds = new Set();
  const ioValues = new Map(Object.entries(stored));
  const ioWrites = [];

  let quickRows = [];
  let queueRows = [];
  let dialogOutcome = { kind: 'resolve' };
  let quickWriteOutcome = { kind: 'resolve' };

  const notifyQuickObservers = () => {
    for (const observer of quickObservers)
      if (observer.handle.active) observer.callback(quickRows.map((entry) => ({ ...entry })));
  };

  const makeDialogHandle = (request = {}) => {
    const handle = {
      active: true,
      // 宿主的 loading 初值取自 showDialog 的入参（EchoPluginDialog.cpp:29），正文默认未就绪；
      // 桩写死 false/true 会让「插件清除 loading」那条断言变成恒真。
      loading: request.loading === true,
      errorMessage: '',
      contentReady: false,
      changed: makeSignal(),
      closed: makeSignal(),
      close() {
        if (!handle.active) return;
        handle.active = false;
        handle.closed.emit();
      },
    };
    dialogHandles.push(handle);
    return handle;
  };

  const snapshot = {
    hasTrack: true,
    track: { id: 'track-1', hash: 'a'.repeat(32), songId: '123' },
    positionMs: 0,
    durationMs: 60_000,
    quality: 'standard',
    effect: 'none',
    loading: false,
    displayState: 'playing',
    playMode: 0,
    personalFm: false,
    // 宿主 snapshot() 里插件会读的键补齐（EchoPluginPlayer.cpp:430-480）：
    // sourceKind 来自 m_host.sourceKind()（伴唱多轨时是 "lanes"，PlaybackService.cpp:1144），
    // fm 是一张 map，插件只取 sideTracks。缺了它们，守卫与 FM 分支在桩里无从触发。
    sourceKind: 'catalog',
    fm: { sideTracks: [] },
  };

  const ctx = {
    active: true,
    sessionInvalidated: makeSignal(),
    kugou: {
      account: { loggedIn: false, userId: '' },
      accountChanged: makeSignal(),
      request() {
        return operation(null);
      },
    },
    player: {
      snapshot,
      positionMs: 0,
      climax: { count: 0, row: () => ({}) },
      on(id, event, callback, immediate) {
        // 宿主对不认识的事件名直接返回 nullptr，且不留下任何注册（EchoPluginPlayer.cpp:574）。
        if (!PLAYER_EVENTS.includes(event)) return null;
        // id 不合规同样是「没建注册」，桩不能先记账再给空句柄，否则留下影子注册。
        const handle = makeRegistration('player:' + id, activeRegistrationIds);
        if (!handle) return null;
        playerRegistrations.push({ id, event, callback, immediate, handle });
        return handle;
      },
      audioSource: {
        registerResolver(id, definition) {
          const handle = makeRegistration('audio:' + id, activeRegistrationIds);
          if (!handle) return null;
          const registration = { id, definition, handle };
          audioSourceRegistrations.push(registration);
          return handle;
        },
      },
      // 切歌预告要能读到队列行；默认空队列（现有用例不依赖它）。
      queue: {
        row: (index) => queueRows[index] ?? null,
      },
      // 契约里这些方法同步返回 EchoPluginOperation（packages/sdk/index.d.ts:1412-1421），
      // 写成 async 会把 operation 再包一层 Promise，awaitOperation 当场判它无效并抛错，
      // 于是「stop 之后再接 play」这类链式续体在测试里永远走不到。
      playIndex(index) {
        playerActions.push('playIndex');
        playerCalls.push({ name: 'playIndex', index });
        return operation();
      },
      control(action) {
        playerActions.push('control:' + action);
        playerCalls.push({ name: 'control', action });
        return operation();
      },
      play() {
        playerActions.push('play');
        playerCalls.push({ name: 'play' });
        return operation();
      },
      next() {
        playerActions.push('next');
        playerCalls.push({ name: 'next' });
        return operation();
      },
      seek(position) {
        playerActions.push('seek');
        playerCalls.push({ name: 'seek', position });
        return operation();
      },
    },
    playlist: { snapshot: [], tracks: () => [] },
    pluginManagement: {
      list() {
        return operation(quickRows.map((entry) => ({ ...entry })));
      },
      observe(id, callback) {
        const handle = makeRegistration('watch:' + id, activeRegistrationIds);
        quickObservers.push({ id, callback, handle });
        callback(quickRows.map((entry) => ({ ...entry })));
        return operation(handle);
      },
      setEnabled(installationId, enabled) {
        quickWrites.push({ installationId, enabled });
        if (quickWriteOutcome.kind === 'reject') {
          const code = quickWriteOutcome.code;
          quickWriteOutcome = { kind: 'resolve' };
          return {
            state: 3,
            errorCode: code,
            errorMessage: 'Plugin state change rejected: ' + code,
            completed: makeSignal(),
          };
        }
        const apply = (receipt) => {
          quickRows = quickRows.map((entry) =>
            entry.installationId === receipt.installationId ? { ...entry, ...receipt } : entry,
          );
          notifyQuickObservers();
          return quickRows.find((entry) => entry.installationId === receipt.installationId);
        };
        if (quickWriteOutcome.kind === 'defer') {
          const pending = { state: 0, result: null, completed: makeSignal() };
          quickWriteOutcome.settle = (receipt) => {
            quickWriteOutcome = { kind: 'resolve' };
            apply(receipt);
            pending.state = 2;
            pending.result = { ...receipt };
            pending.completed.emit();
          };
          return pending;
        }
        const receipt = {
          ...quickRows.find((entry) => entry.installationId === installationId),
          installationId,
          enabled,
        };
        apply(receipt);
        return operation({ ...receipt });
      },
    },
    ui: {
      state: {},
      setState(value) {
        this.state = value;
      },
      registerSettings(component) {
        settingsRequests.push(component);
        if (options.failSettings) throw new Error('无法注册设置面板');
        // 桩比宿主严：宿主只在路径为空或不以 .qml 结尾时返回 nullptr（EchoPluginUi.cpp:155-159），
        // 拼错但仍是 .qml 的名字照样拿到租约，真机表现为设置页空白。这里额外查文件是否存在，
        // 是为了让改名类回归在测试里就失败，而不是绿到运行期。
        if (!existsSync(new URL('../plugins/miaomiao-tools/' + String(component), import.meta.url)))
          return null;
        return makeRegistration('settings', activeRegistrationIds);
      },
      registerTitlebarActionDefinition(id, definition) {
        const handle = makeRegistration('titlebar:' + id, activeRegistrationIds);
        if (!handle) return null;
        titlebarActions.push({ id, definition, handle });
        return Object.assign(handle, {
          revision: '1',
          busy: false,
          state: { title: definition.title, icon: definition.icon },
          update: () => true,
          refresh: () => {},
          invoke: () => operation(definition.onClick()),
          cancel: () => {},
        });
      },
      showDialog(options) {
        dialogRequests.push(options);
        if (dialogOutcome.kind === 'reject') {
          const code = dialogOutcome.code;
          dialogOutcome = { kind: 'resolve' };
          return {
            state: 3,
            errorCode: code,
            errorMessage: 'dialog load failed: ' + code,
            completed: makeSignal(),
          };
        }
        const handle = makeDialogHandle(options);
        if (dialogOutcome.kind === 'defer') {
          const pending = { state: 0, result: null, completed: makeSignal() };
          dialogOutcome.resolve = () => {
            dialogOutcome = { kind: 'resolve' };
            pending.state = 2;
            pending.result = handle;
            pending.completed.emit();
          };
          return pending;
        }
        return operation(handle);
      },
      parts: {
        errorMessage: '',
        contribute(id, selector, definition) {
          // 贡献项的选择器同样过 validSelector（EchoPluginUiParts.cpp:607）：
          // 桩不校验的话，拼错的键在测试里照样注册成功，真机上直接空手而归。
          if (!validSelector(selector ?? {})) return null;
          const handle = makeRegistration('contribution:' + id, activeRegistrationIds);
          if (!handle) return null;
          const contribution = { id, selector, definition, handle };
          contributions.push(contribution);
          return handle;
        },
        observeChanges(id, selector, changes, callback, immediate) {
          // 宿主对不认识的观察组与不合规的选择器是直接返回 nullptr 并记一条 error
          // （EchoPluginUiParts.cpp:400、EchoUiPartRegistry.cpp:614）：桩无条件答应的话，
          // 拼错的注册能一路绿到运行期；照宿主返回 null，注册链就按真实后果失败。
          for (const group of changes) if (!PART_CHANGE_GROUPS.includes(group)) return null;
          if (!validSelector(selector ?? {})) return null;
          const handle = makeRegistration('parts:' + id, activeRegistrationIds);
          if (!handle) return null;
          const registration = { id, selector, changes, callback, immediate, handle };
          partsObservations.push(registration);
          return handle;
        },
      },
    },
    io: {
      readValue(key) {
        return operation(ioValues.get(key));
      },
      writeValue(key, value) {
        ioValues.set(key, value);
        ioWrites.push({ key, value });
        return operation();
      },
    },
    toast: {
      info(message, options) {
        toasts.push({ level: 'info', message, options });
        return operation();
      },
      success(message, options) {
        toasts.push({ level: 'success', message, options });
        return operation();
      },
      warning(message, options) {
        toasts.push({ level: 'warning', message, options });
        return operation();
      },
    },
    registerCommand(id, handler) {
      commands.set(id, handler);
    },
    onDispose(callback) {
      disposers.push(callback);
      return makeRegistration('dispose');
    },
  };

  // 注册期抛错（例如 failSettings）也算 harness 结果，由用例自己断言 activateError。
  let activateError = null;
  try {
    await activate(ctx);
  } catch (error) {
    activateError = error;
  }

  return {
    ctx,
    commands,
    contributions,
    partsObservations,
    playerRegistrations,
    audioSourceRegistrations,
    activeRegistrationIds,
    toasts,
    playerActions,
    playerCalls,
    disposers,
    activateError,
    ioWrites,
    snapshot,
    patch: (value) => commands.get('miaomiao.patch')(value),
    reset: () => commands.get('miaomiao.reset')(),
    setQueueRows(rows) {
      queueRows = rows.map((entry) => ({ ...entry }));
    },
    activeContribution(id) {
      return contributions.filter((entry) => entry.id === id && entry.handle.active);
    },
    activePlayer(id, event) {
      return playerRegistrations.filter(
        (entry) => entry.id === id && entry.handle.active && (!event || entry.event === event),
      );
    },
    latestPlayer(id, event) {
      return this.activePlayer(id, event).at(-1);
    },
    titlebarActions,
    dialogRequests,
    dialogHandles,
    settingsRequests,
    quickObservers,
    quickWrites,
    activeTitlebar(id) {
      return titlebarActions.filter((entry) => entry.id === id && entry.handle.active);
    },
    async clickTitlebar(id) {
      const entry = titlebarActions.filter((item) => item.id === id).at(-1);
      if (!entry) throw new Error('no titlebar action: ' + id);
      await entry.definition.onClick();
    },
    setQuickRows(rows) {
      quickRows = rows.map((row) => ({ ...row }));
    },
    pushQuickRows(rows) {
      quickRows = rows.map((row) => ({ ...row }));
      notifyQuickObservers();
    },
    failNextQuickWrite(code) {
      quickWriteOutcome = { kind: 'reject', code };
    },
    /** 让下一次启停写入挂起，返回 settle(回执) 完成它（宿主会先推送目录再交付结果）。 */
    deferQuickWrite() {
      quickWriteOutcome = { kind: 'defer', settle: null };
      return (receipt) => quickWriteOutcome.settle?.(receipt);
    },
    failDialogOpen(code) {
      dialogOutcome = { kind: 'reject', code };
    },
    deferDialogOpen() {
      dialogOutcome = { kind: 'defer', resolve: null };
      return () => dialogOutcome.resolve();
    },
    closeDialog(index = -1) {
      dialogHandles.at(index)?.close();
    },
    dispose() {
      for (const callback of disposers.splice(0)) callback();
      deactivate();
    },
  };
}

/** ctx.pluginManagement 目录行；字段严格照搬 InstalledPlugin 契约。 */
function quickRow(installationId, overrides = {}) {
  return {
    installationId,
    id: 'plugin-' + installationId,
    name: 'Plugin ' + installationId,
    version: '1.0.0',
    enabled: true,
    state: 'Active',
    canToggle: true,
    reason: '',
    ...overrides,
  };
}

function activatedPart(overrides = {}) {
  const invocations = [];
  const part = {
    id: 'song-row-1',
    key: 'song.row',
    valid: true,
    visible: true,
    state: { enabled: true },
    invoke(action) {
      invocations.push(action);
      return operation();
    },
    ...overrides,
  };
  return { part, invocations };
}

const activated = (part) => ({
  type: 'event',
  event: 'activated',
  part,
  payload: {},
});

test('miaomiao-tools registers nothing feature-owned while every switch is off', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  assert.equal(
    h.partsObservations.some((entry) => entry.id === 'single-click'),
    false,
  );
  assert.deepEqual(h.activeTitlebar('quick-switch'), []);
  assert.equal(h.activeContribution('quick-to-bottom').length, 0);
  assert.equal(h.activeContribution('speed-run').length, 0);
  assert.equal(h.activeContribution('mv-quality-page').length, 0);
  assert.equal(h.activeContribution('mv-quality-window').length, 0);
  assert.equal(h.activePlayer('miaomiao-preview').length, 0);
  assert.equal(h.activePlayer('miaomiao-track').length, 0);
  assert.equal(h.activePlayer('miaomiao-climax').length, 0);
  assert.equal(h.activePlayer('miaomiao-ended').length, 0);
  assert.equal(
    h.audioSourceRegistrations.some((entry) => entry.handle.active),
    false,
  );
  assert.equal(h.ctx.kugou.accountChanged.size, 0);
  assert.equal(h.ctx.sessionInvalidated.size, 0);
});

test('singleClick conditionally registers, deduplicates, filters events, releases stale queued callbacks', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  await h.patch({ singleClick: true });
  let singleClick = h.partsObservations.find((entry) => entry.id === 'single-click');
  assert.ok(singleClick);
  assert.equal(singleClick.selector.role, 'song.row');
  assert.deepEqual(singleClick.changes, ['event'], '只订阅交互事件，不接管行数据/几何变化');
  assert.equal(singleClick.immediate, false);

  await h.patch({ singleClick: true });
  assert.equal(h.partsObservations.filter((entry) => entry.id === 'single-click').length, 1);

  const { part, invocations } = activatedPart();
  singleClick.callback(activated(part));
  assert.deepEqual(invocations, ['play']);
  singleClick.callback(activated(part));
  assert.deepEqual(invocations, ['play'], '350ms duplicate is dropped');

  singleClick.callback({ type: 'added', part });
  singleClick.callback({ type: 'event', event: 'changed', part, payload: {} });
  singleClick.callback(activated({ ...part, id: 'song-row-2', valid: false }));
  singleClick.callback(activated({ ...part, id: 'song-row-3', visible: false }));
  assert.deepEqual(invocations, ['play']);

  const staleCallback = singleClick.callback;
  const staleHandle = singleClick.handle;
  await h.patch({ singleClick: false });
  assert.equal(staleHandle.active, false);
  // 断言必须看被投递的那个 part：回调只会 invoke 事件里带的对象，盯旧对象的数组恒真。
  const staleHit = activatedPart({ id: 'stale-old' });
  staleCallback(activated(staleHit.part));
  assert.deepEqual(staleHit.invocations, [], 'disposed registration cannot fire');

  await h.patch({ singleClick: true });
  const current = h.partsObservations.find(
    (entry) => entry.id === 'single-click' && entry.handle.active,
  );
  assert.ok(current);
  assert.notEqual(current.callback, staleCallback);
  const staleAfterReenable = activatedPart({ id: 'stale-old-2' });
  staleCallback(activated(staleAfterReenable.part));
  assert.deepEqual(
    staleAfterReenable.invocations,
    [],
    'old registration cannot fire after re-enable',
  );

  const fresh = activatedPart({ id: 'song-row-recreated', key: 'song.row' });
  current.callback(activated(fresh.part));
  assert.deepEqual(fresh.invocations, ['play']);

  // Feature checks remain in addition to disposal.
  await h.patch({ singleClick: false });
  const disabled = h.partsObservations.at(-1);
  const disabledHit = activatedPart({ id: 'x' });
  disabled.callback(activated(disabledHit.part));
  assert.deepEqual(disabledHit.invocations, [], 'feature-off callback stays inert');
});

test('singleClick feature-off duplicate + validity checks are retained', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ singleClick: true });
  const registration = h.partsObservations.find((entry) => entry.id === 'single-click');
  const { part, invocations } = activatedPart();
  registration.callback(activated(part));
  assert.deepEqual(invocations, ['play']);

  // 部件失效或不可见时不 invoke：宿主把行回收后事件仍可能迟到。
  const broken = activatedPart({ id: 'song-row-invalid', valid: false });
  registration.callback(activated(broken.part));
  assert.deepEqual(broken.invocations, [], 'invalid part must not be invoked');
  const hidden = activatedPart({ id: 'song-row-hidden', visible: false });
  registration.callback(activated(hidden.part));
  assert.deepEqual(hidden.invocations, [], 'invisible part must not be invoked');

  await h.patch({ singleClick: true });
  assert.equal(
    h.partsObservations.filter(
      (entry) => entry.id === 'single-click' && entry.handle && entry.handle.active,
    ).length,
    1,
    '重复开启不得叠加第二个观察器',
  );

  await h.patch({ singleClick: false });
  // 迟到的回调必须被挡住。真正承重的是 epoch：关开关时 syncSlot 走 disposeSlot，先自增 epoch
  // 再 dispose（entry.ts:147），回调里的 `token !== epoch` 判定当场生效；`!desired.singleClick`
  // 是同一次判定里的第二道门，覆盖「还没走到 dispose」的窗口。
  // 断言必须落在这一轮新送达的部件上——上一轮的 invocations 早已不再增长，拿它断言等于没断。
  const staleHit = activatedPart({ id: 'other' });
  registration.callback(activated(staleHit.part));
  assert.deepEqual(staleHit.invocations, [], 'feature-off callback stays inert');
});

test('quickToBottom conditionally contributes + disposes without affecting other insertions', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  await h.patch({ quickToBottom: true });
  const quick = h.activeContribution('quick-to-bottom').at(-1);
  assert.ok(quick);
  assert.deepEqual(quick.selector, { role: 'scroll.container' });
  assert.deepEqual(quick.definition, {
    operation: 'insert',
    position: 'foreground',
    component: 'qml/QuickToBottom.qml',
  });

  await h.patch({ quickToBottom: true });
  assert.equal(h.activeContribution('quick-to-bottom').length, 1);

  await h.patch({ speedrun: true });
  assert.equal(h.activeContribution('speed-run').length, 1);
  await h.patch({ quickToBottom: false });
  assert.equal(quick.handle.active, false);
  assert.equal(h.activeContribution('quick-to-bottom').length, 0);
  assert.equal(h.activeContribution('speed-run').length, 1, 'other contribution stays');

  await h.patch({ quickToBottom: true });
  assert.equal(h.activeContribution('quick-to-bottom').length, 1);
});

test('speedrun contribution + shared listeners follow desired.speedrun; external command cannot force it on', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  h.commands.get('miaomiao.speedrun')({ active: true });
  assert.equal(h.activeContribution('speed-run').length, 0);

  await h.patch({ speedrun: true });
  const speed = h.activeContribution('speed-run').at(-1);
  assert.ok(speed);
  assert.equal(speed.definition.position, 'after');
  assert.deepEqual(speed.definition.layout, { preferredWidth: 36, preferredHeight: 36 });
  assert.equal(speed.selector.key, 'lyricOffsetAction-0');
  assert.equal(speed.selector.surface, 'playback');
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-climax', 'climaxchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended', 'ended').length, 0);

  h.commands.get('miaomiao.speedrun')({ active: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  assert.equal(h.activeContribution('speed-run').length, 1);
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);

  await h.patch({ speedrun: false });
  assert.equal(speed.handle.active, false);
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 0);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 0);
  assert.equal(h.activePlayer('miaomiao-climax', 'climaxchange').length, 0);
});

test('mvAudio conditionally contributes both injectors + before-catalog resolver; shared listeners remain for consumers', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  await h.patch({ mvAudio: true });
  assert.equal(h.activeContribution('mv-quality-page').length, 1);
  assert.equal(h.activeContribution('mv-quality-window').length, 1);
  const mvPage = h.activeContribution('mv-quality-page').at(-1);
  const mvWindow = h.activeContribution('mv-quality-window').at(-1);
  assert.equal(mvPage.definition.component, 'qml/MvQualityInjector.qml');
  assert.equal(mvPage.definition.position, 'foreground');
  assert.equal(mvWindow.definition.component, 'qml/MvQualityInjector.qml');
  assert.deepEqual(mvPage.selector, { role: 'playback.page' });
  assert.deepEqual(mvWindow.selector, { role: 'background.window' });

  const resolver = h.audioSourceRegistrations.find((entry) => entry.id === 'miaomiao-mv');
  assert.ok(resolver?.handle.active);
  assert.equal(resolver.definition.order, 100);
  assert.equal(resolver.definition.position, 'before-catalog');
  assert.equal(resolver.definition.match({ track: {}, quality: '', effect: 'none' }), false);

  await h.patch({ mvAudio: true });
  assert.equal(h.activeContribution('mv-quality-page').length, 1);
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);

  await h.patch({ speedrun: true });
  await h.patch({ mvAudio: false });
  assert.equal(mvPage.handle.active, false);
  assert.equal(mvWindow.handle.active, false);
  assert.equal(resolver.handle.active, false);
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-climax', 'climaxchange').length, 1);
});

test('nextPreview + completionExp + speedrun + mvAudio shared listener refcounts', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  await h.patch({ nextPreview: true });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended', 'ended').length, 1);
  assert.equal(h.activePlayer('miaomiao-climax', 'climaxchange').length, 0);
  assert.equal(h.ctx.kugou.accountChanged.size, 0);

  await h.patch({ completionExp: true });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended', 'ended').length, 1);
  assert.equal(h.ctx.kugou.accountChanged.size, 1);
  assert.equal(h.ctx.sessionInvalidated.size, 1);

  await h.patch({ speedrun: true });
  await h.patch({ mvAudio: true });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-climax', 'climaxchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended', 'ended').length, 1);

  await h.patch({ nextPreview: false });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended', 'ended').length, 1);
  await h.patch({ completionExp: false });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended', 'ended').length, 0);
  assert.equal(h.ctx.kugou.accountChanged.size, 0);
  assert.equal(h.ctx.sessionInvalidated.size, 0);
  await h.patch({ speedrun: false });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 1);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 1);
  await h.patch({ mvAudio: false });
  assert.equal(h.activePlayer('miaomiao-preview', 'timeupdate').length, 0);
  assert.equal(h.activePlayer('miaomiao-track', 'trackchange').length, 0);
});

test('stale shared callbacks cannot run after feature off + re-enable', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  h.setQueueRows([
    { title: 'A', artistText: 'a', isCurrent: true },
    { title: 'B', artistText: 'b' },
  ]);
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];

  await h.patch({ speedrun: true, nextPreview: true, mvAudio: true, completionExp: true });
  const stalePreview = h.activePlayer('miaomiao-preview', 'timeupdate').at(-1).callback;
  const staleTrack = h.activePlayer('miaomiao-track', 'trackchange').at(-1).callback;
  const staleClimax = h.activePlayer('miaomiao-climax', 'climaxchange').at(-1).callback;
  const staleEnded = h.activePlayer('miaomiao-ended', 'ended').at(-1).callback;

  await h.patch({ speedrun: false, nextPreview: false, mvAudio: false, completionExp: false });
  await h.patch({ speedrun: true, nextPreview: true, mvAudio: true, completionExp: true });

  // 开关全部重新打开、快照落在预告窗口内：撤掉任一条令牌门，旧回调就会真的弹预告/计经验。
  h.snapshot.positionMs = 58_000;
  const toastsBefore = h.toasts.length;
  const callsBefore = h.playerCalls.length;
  staleTrack(h.snapshot);
  stalePreview(h.snapshot);
  staleClimax(h.snapshot);
  staleEnded(h.snapshot);
  assert.equal(h.toasts.length, toastsBefore, 'stale registrations cannot toast');
  assert.equal(h.playerCalls.length, callsBefore, 'stale registrations cannot drive playback');

  // 反向对照：同一批副作用必须由当前会话的回调产生，否则上面两条只是恒真。
  h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  assert.ok(
    h.toasts.length > toastsBefore,
    'current registrations must still produce the same side effects',
  );
});

test('initial persisted settings synchronize contributions + subscriptions after first read', async (t) => {
  const h = await makeHarness({
    settings: {
      singleClick: true,
      nextPreview: true,
      completionExp: true,
      quickToBottom: true,
      speedrun: true,
      mvAudio: true,
      quickSwitch: true,
    },
  });
  t.after(() => h.dispose());

  assert.equal(
    h.partsObservations.some((entry) => entry.id === 'single-click' && entry.handle.active),
    true,
  );
  assert.equal(h.activeTitlebar('quick-switch').length, 1);
  assert.equal(h.activeContribution('quick-to-bottom').length, 1);
  assert.equal(h.activeContribution('speed-run').length, 1);
  assert.equal(h.activeContribution('mv-quality-page').length, 1);
  assert.equal(h.activeContribution('mv-quality-window').length, 1);
  assert.equal(h.activePlayer('miaomiao-preview').length, 1);
  assert.equal(h.activePlayer('miaomiao-track').length, 1);
  assert.equal(h.activePlayer('miaomiao-climax').length, 1);
  assert.equal(h.activePlayer('miaomiao-ended').length, 1);
  assert.equal(
    h.audioSourceRegistrations.some((entry) => entry.id === 'miaomiao-mv' && entry.handle.active),
    true,
  );
  assert.equal(h.ctx.kugou.accountChanged.size, 1);
  assert.equal(h.ctx.sessionInvalidated.size, 1);
});

test('in-flight MV resolution cannot return or clear after feature off + source release', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ mvAudio: true });

  const songMvOp = {
    state: 0,
    result: null,
    errorMessage: '',
    completed: makeSignal(),
  };
  const kugouRequests = [];
  h.ctx.kugou.request = (name, args) => {
    kugouRequests.push({ name, args });
    if (name === 'songMv') return songMvOp;
    return operation([]);
  };

  h.commands.get('miaomiao.mvAudio')();
  assert.equal(h.ctx.ui.state.mvActive, true, 'mvBinding was armed');

  const resolver = h.audioSourceRegistrations.find(
    (entry) => entry.id === 'miaomiao-mv' && entry.handle.active,
  );
  assert.ok(resolver);
  const matchContext = {
    track: { hash: 'a'.repeat(32) },
    quality: 'standard',
    effect: 'none',
    forceReload: false,
  };
  assert.equal(resolver.definition.match(matchContext), true);

  const pending = resolver.definition.resolve({
    ...matchContext,
    track: { ...matchContext.track, songId: '123' },
    request: { track: () => true },
  });

  // `match` passed; `resolve` is waiting for `songMv`.
  assert.equal(
    kugouRequests.some((request) => request.name === 'songMv'),
    true,
  );
  await h.patch({ mvAudio: false });
  assert.equal(h.ctx.ui.state.mvActive, false, 'mvBinding cleared');
  assert.equal(resolver.handle.active, false, 'matching resolver disposed');

  const toastCountBeforeResolve = h.toasts.length;
  songMvOp.state = 2;
  songMvOp.result = [
    {
      audio_fallback_eligible: true,
      duration_ms: 60_000,
      sources: [{ hash: 'candidate' }],
    },
  ];
  songMvOp.completed.emit();

  assert.equal(await pending, null);
  assert.equal(
    kugouRequests.some((request) => request.name === 'videoUrl'),
    false,
    'stale response must not request MV URLs',
  );
  assert.equal(h.toasts.length, toastCountBeforeResolve, 'stale request cannot toast or clear');
  assert.equal(h.ctx.ui.state.mvActive, false);
});

test('miaomiao.reset disposes every feature-owned registration + clears session state', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  await h.patch({
    singleClick: true,
    nextPreview: true,
    completionExp: true,
    quickToBottom: true,
    speedrun: true,
    mvAudio: true,
  });
  h.commands.get('miaomiao.speedrun')({ active: true });

  const beforeResetContributions = h.activeContribution('quick-to-bottom').length;
  assert.equal(beforeResetContributions, 1);

  await h.reset();

  for (const id of ['quick-to-bottom', 'speed-run', 'mv-quality-page', 'mv-quality-window']) {
    assert.equal(h.activeContribution(id).length, 0, id);
  }
  for (const id of ['miaomiao-preview', 'miaomiao-track', 'miaomiao-climax', 'miaomiao-ended']) {
    assert.equal(h.activePlayer(id).length, 0, id);
  }
  assert.equal(
    h.partsObservations.find((entry) => entry.id === 'single-click').handle.active,
    false,
  );
  // The observer list contains disposed entries; no *active* single-click remains.
  assert.equal(
    h.partsObservations.some((entry) => entry.id === 'single-click' && entry.handle.active),
    false,
  );
  assert.equal(
    h.audioSourceRegistrations.some((entry) => entry.id === 'miaomiao-mv' && entry.handle.active),
    false,
  );
  assert.equal(h.ctx.kugou.accountChanged.size, 0);
  assert.equal(h.ctx.sessionInvalidated.size, 0);
});

test('plugin disposal releases every registration slot and signal', async (t) => {
  const h = await makeHarness();
  await h.patch({
    singleClick: true,
    nextPreview: true,
    completionExp: true,
    quickToBottom: true,
    speedrun: true,
    mvAudio: true,
    quickSwitch: true,
  });
  h.dispose();

  const allContributions = h.contributions.filter((entry) => entry.handle.active);
  assert.deepEqual(allContributions, []);
  assert.deepEqual(
    h.titlebarActions.filter((entry) => entry.handle.active),
    [],
  );
  const activePlayer = h.playerRegistrations.filter((entry) => entry.handle.active);
  assert.deepEqual(activePlayer, []);
  const activeParts = h.partsObservations.filter((entry) => entry.handle.active);
  assert.deepEqual(activeParts, []);
  const activeAudio = h.audioSourceRegistrations.filter((entry) => entry.handle.active);
  assert.deepEqual(activeAudio, []);
  assert.equal(h.ctx.kugou.accountChanged.size, 0);
  assert.equal(h.ctx.sessionInvalidated.size, 0);
});

test('queued commands from a disposed session cannot affect re-enabled session', async (t) => {
  const first = await makeHarness();
  const stalePatch = first.commands.get('miaomiao.patch');
  const staleReset = first.commands.get('miaomiao.reset');
  const staleSpeedrun = first.commands.get('miaomiao.speedrun');
  const staleMvAudio = first.commands.get('miaomiao.mvAudio');
  const staleDiag = first.commands.get('miaomiao.diag');
  first.dispose();

  const second = await makeHarness();
  t.after(() => second.dispose());
  await second.patch({ singleClick: true, speedrun: true, mvAudio: true });

  await stalePatch({ singleClick: false, speedrun: false, mvAudio: false });
  await staleReset();
  staleSpeedrun({ active: false });
  staleMvAudio();
  staleDiag({ where: 'stale' });

  assert.equal(
    second.partsObservations.some((entry) => entry.id === 'single-click' && entry.handle.active),
    true,
  );
  assert.equal(second.activeContribution('speed-run').length, 1);
  assert.equal(second.activeContribution('mv-quality-page').length, 1);
  assert.equal(second.activeContribution('mv-quality-window').length, 1);
  assert.equal(
    second.audioSourceRegistrations.some(
      (entry) => entry.id === 'miaomiao-mv' && entry.handle.active,
    ),
    true,
  );
});

test('a revoked catalog subscription closes the dialog instead of showing stale rows', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.setQuickRows([quickRow('a')]);
  await h.clickTitlebar('quick-switch');
  assert.equal(h.ctx.ui.state.quickSwitchRows.length, 1);

  // 宿主在换账号/撤销读取授权时销毁订阅句柄（不是插件自己 dispose）。
  h.quickObservers.at(-1).handle.dispose();
  assert.deepEqual(h.ctx.ui.state.quickSwitchRows, []);
  assert.equal(h.dialogHandles.at(-1).active, false, 'dialog is dismissed with the grant');
  assert.match(h.toasts.at(-1).message, /授权|重新打开/);

  // 之后再次点击能重新订阅，不会复用已失效的句柄。
  await h.clickTitlebar('quick-switch');
  assert.equal(h.quickObservers.length, 2);
  assert.equal(h.quickObservers.at(-1).handle.active, true);
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => row.installationId),
    ['a'],
  );
});

test('quick-switch toggle writes the host preference once and merges the receipt', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.setQuickRows([quickRow('a'), quickRow('b', { enabled: false, state: 'Disabled' })]);
  await h.clickTitlebar('quick-switch');
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => row.enabled),
    [true, false],
  );
  assert.equal(h.ctx.ui.state.quickSwitchPending, '');

  const settle = h.deferQuickWrite();
  const toggling = h.commands.get('miaomiao.quickToggle')({ installationId: 'b' });
  assert.deepEqual(h.quickWrites, [{ installationId: 'b', enabled: true }]);
  assert.equal(h.ctx.ui.state.quickSwitchPending, 'b');
  // 在途那行只说「正在保存」，其它行保持自己的运行状态文案。
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => row.hint),
    ['运行中', '正在保存…'],
  );

  // 在途写入期间不重复提交，也不接受别的行插队。
  await h.commands.get('miaomiao.quickToggle')({ installationId: 'b' });
  await h.commands.get('miaomiao.quickToggle')({ installationId: 'a' });
  assert.equal(h.quickWrites.length, 1);

  settle(quickRow('b', { enabled: true, state: 'Active' }));
  await toggling;
  assert.equal(h.ctx.ui.state.quickSwitchPending, '');
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => [row.installationId, row.enabled, row.hint]),
    [
      ['a', true, '运行中'],
      ['b', true, '运行中'],
    ],
  );
});

test('a rejected toggle keeps the catalog and reports the host reason', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.setQuickRows([quickRow('a'), quickRow('b', { enabled: false, state: 'Disabled' })]);
  await h.clickTitlebar('quick-switch');

  h.failNextQuickWrite('PermissionDenied');
  await h.commands.get('miaomiao.quickToggle')({ installationId: 'a' });
  assert.equal(h.ctx.ui.state.quickSwitchPending, '');
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => row.enabled),
    [true, false],
  );
  assert.match(h.toasts.at(-1).message, /授权/);

  // 宿主判定不可切换的行、目录外的行与缺参数都不发起写入。
  h.pushQuickRows([quickRow('locked', { canToggle: false, reason: 'SelfTarget' })]);
  await h.commands.get('miaomiao.quickToggle')({ installationId: 'locked' });
  await h.commands.get('miaomiao.quickToggle')({ installationId: 'missing' });
  await h.commands.get('miaomiao.quickToggle')({});
  assert.equal(h.quickWrites.length, 1);
});

test('a toggle after the dialog closed cannot reach the host', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.setQuickRows([quickRow('a')]);
  await h.clickTitlebar('quick-switch');
  assert.equal(h.ctx.ui.state.quickSwitchRows.length, 1);

  h.closeDialog();
  assert.deepEqual(h.ctx.ui.state.quickSwitchRows, []);
  await h.commands.get('miaomiao.quickToggle')({ installationId: 'a' });
  assert.deepEqual(h.quickWrites, []);
});

test('quick-switch opens one dialog, publishes the catalog and releases it on close', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.setQuickRows([quickRow('a'), quickRow('b', { enabled: false, state: 'Disabled' })]);

  const settle = h.deferDialogOpen();
  const opening = h.clickTitlebar('quick-switch');
  assert.equal(h.dialogRequests.length, 1);
  assert.deepEqual(h.dialogRequests[0], {
    component: 'qml/QuickSwitchDialog.qml',
    width: 420,
    title: '快捷开关',
    modal: true,
    closeOnMask: true,
    loading: true,
  });

  await h.clickTitlebar('quick-switch');
  assert.equal(h.dialogRequests.length, 1, 'opening cannot stack a second dialog');
  assert.equal(h.quickObservers.length, 0, 'no subscription before the dialog exists');

  settle();
  await opening;

  assert.equal(h.dialogHandles.at(-1).loading, false, 'business loading cleared');
  assert.equal(h.quickObservers.length, 1);
  assert.equal(h.quickObservers.at(-1).id, 'quick-switch');
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => [row.installationId, row.enabled, row.hint]),
    [
      ['a', true, '运行中'],
      ['b', false, '已停用'],
    ],
  );

  // 宿主推送新目录时实时刷新，且不重复订阅。
  h.pushQuickRows([quickRow('a', { state: 'Failed' })]);
  assert.deepEqual(
    h.ctx.ui.state.quickSwitchRows.map((row) => [row.installationId, row.hint]),
    [['a', '加载失败']],
  );
  assert.equal(h.quickObservers.length, 1);

  h.closeDialog();
  assert.equal(h.quickObservers.at(-1).handle.active, false, 'closed dialog unsubscribes');
  assert.deepEqual(h.ctx.ui.state.quickSwitchRows, []);

  await h.clickTitlebar('quick-switch');
  assert.equal(h.dialogRequests.length, 2);
  assert.equal(h.quickObservers.filter((entry) => entry.handle.active).length, 1);

  // 关闭开关连带关掉弹窗并撤销订阅。
  const openDialog = h.dialogHandles.at(-1);
  await h.patch({ quickSwitch: false });
  assert.equal(openDialog.active, false);
  assert.equal(h.quickObservers.filter((entry) => entry.handle.active).length, 0);
  assert.deepEqual(h.ctx.ui.state.quickSwitchRows, []);
});

test('a failed dialog open leaves no subscription and clears the opening guard', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.failDialogOpen('Unavailable');

  await h.clickTitlebar('quick-switch');
  assert.equal(h.dialogHandles.length, 0);
  assert.equal(h.quickObservers.length, 0);
  assert.equal(h.toasts.at(-1).level, 'warning');
  assert.match(h.toasts.at(-1).message, /快捷开关/);

  // 用户在正文加载期间关掉弹窗（Canceled）不算故障，不再提示。
  const beforeCancel = h.toasts.length;
  h.failDialogOpen('Canceled');
  await h.clickTitlebar('quick-switch');
  assert.equal(h.toasts.length, beforeCancel);

  // 守卫每次都会释放：再次点击能重新发起打开。
  h.setQuickRows([quickRow('a')]);
  await h.clickTitlebar('quick-switch');
  assert.equal(h.dialogRequests.length, 3);
  assert.equal(h.quickObservers.filter((entry) => entry.handle.active).length, 1);
});

test('a dialog delivered after the session ended closes itself without subscribing', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ quickSwitch: true });
  h.setQuickRows([quickRow('a')]);

  const settle = h.deferDialogOpen();
  const opening = h.clickTitlebar('quick-switch');
  h.dispose();
  settle();
  await opening;

  assert.equal(h.quickObservers.length, 0, 'no catalog subscription for a dead session');
  assert.equal(h.dialogHandles.at(-1).active, false, 'late dialog closes itself');
});

test('quickSwitch registers the titlebar entry only while the switch is on', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  await h.patch({ quickSwitch: true });
  assert.equal(h.activeTitlebar('quick-switch').length, 1);
  const action = h.activeTitlebar('quick-switch').at(-1);
  assert.equal(action.definition.title, '快捷开关');
  assert.equal(action.definition.tooltip, '快捷开关插件');
  assert.equal(action.definition.icon, 'adjustments-horizontal');
  assert.equal(action.definition.defaultPlacement, 'toolbar');
  assert.equal(h.ctx.ui.state.quickSwitch, true);

  await h.patch({ quickSwitch: true });
  assert.equal(h.activeTitlebar('quick-switch').length, 1, 'no duplicate registration');

  await h.patch({ quickSwitch: false });
  assert.equal(action.handle.active, false);
  assert.deepEqual(h.activeTitlebar('quick-switch'), []);
  assert.equal(h.ctx.ui.state.quickSwitch, false);

  await h.patch({ quickSwitch: true });
  assert.equal(h.activeTitlebar('quick-switch').length, 1);

  await h.reset();
  assert.deepEqual(h.activeTitlebar('quick-switch'), [], 'reset drops the titlebar entry');
});

test('repeated on + reset + off cycles do not duplicate registrations', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  for (let index = 0; index < 3; index += 1) {
    await h.patch({ singleClick: true, quickToBottom: true, speedrun: true, mvAudio: true });
    await h.patch({ singleClick: true, quickToBottom: true, speedrun: true, mvAudio: true });
    await h.reset();
  }
  assert.equal(
    h.partsObservations.some((entry) => entry.id === 'single-click' && entry.handle.active),
    false,
  );
  assert.equal(h.activeContribution('quick-to-bottom').length, 0);
  assert.equal(h.activePlayer('miaomiao-preview').length, 0);
});

// ── 速刷 / MV 的成功路径 ──

/** 冻结 Date.now：速刷的 1s 节流与重试预算必须能在测试里推进。 */
function withClock(t) {
  const original = Date.now;
  let now = original();
  Date.now = () => now;
  t.after(() => {
    Date.now = original;
  });
  return { advance: (ms) => (now += ms) };
}

/** 宿主 ctx.player.climax：每行 start/end 是归一化后的 0–1 比例。 */
function climaxModel(rows) {
  return { count: rows.length, row: (index) => rows[index] ?? {} };
}

const callsOf = (h, name) => h.playerCalls.filter((entry) => entry.name === name);
const seekTargets = (h) => callsOf(h, 'seek').map((entry) => entry.position);

test('speedrun jumps to the earliest chorus and retries with a 1s throttle, max 3', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([
    { start: 0.6, end: 0.9 },
    { start: 0.3, end: 0.45 },
  ]);
  h.snapshot.positionMs = 5000;
  await h.patch({ speedrun: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  // 多段高潮取起点最早的一段（对齐宿主进度条上的第一组标记）。
  assert.deepEqual(seekTargets(h), [18000]);
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  tick();
  assert.deepEqual(seekTargets(h), [18000], '1s 内不重复跳转');
  clock.advance(1000);
  tick();
  clock.advance(1000);
  tick();
  assert.equal(seekTargets(h).length, 3, '起播后最多重试 3 次');
  clock.advance(1000);
  tick();
  assert.equal(seekTargets(h).length, 3, '预算用尽后不再发起');
});

test('speedrun neither seeks nor spends the budget while the host is loading', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([{ start: 0.5, end: 0.8 }]);
  h.snapshot.positionMs = 1000;
  h.snapshot.loading = true;
  await h.patch({ speedrun: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  for (let index = 0; index < 4; index += 1) {
    clock.advance(1000);
    tick();
  }
  h.snapshot.loading = false;
  h.snapshot.displayState = 'loading';
  clock.advance(1000);
  tick();
  assert.deepEqual(seekTargets(h), [], '加载期（m_loading 等价状态）不发起 seek');
  h.snapshot.displayState = 'playing';
  for (let index = 0; index < 4; index += 1) {
    clock.advance(1000);
    tick();
  }
  // 加载期的空转没有消耗预算：起播后仍然拿得到完整的 3 次重试。
  assert.deepEqual(seekTargets(h), [30000, 30000, 30000]);
});

test('speedrun skips once per chorus, resets the budget on landing and re-arms on replay', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([{ start: 0.6, end: 0.9 }]);
  h.snapshot.positionMs = 5000;
  await h.patch({ speedrun: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const nexts = () => callsOf(h, 'next').length;
  assert.equal(nexts(), 0);
  h.snapshot.positionMs = 40000;
  tick();
  assert.equal(nexts(), 0, '段内不切歌');
  h.snapshot.positionMs = 54000;
  tick();
  tick();
  assert.equal(nexts(), 1, '高潮结束点后恰好切一次');
  // 回到段起点之前（单曲循环重播 / 手动回退）：重新装填。
  h.snapshot.positionMs = 10000;
  clock.advance(1000);
  tick();
  assert.deepEqual(seekTargets(h), [36000, 36000], '落地后预算归零，重播还能再跳');
  h.snapshot.positionMs = 55000;
  tick();
  assert.equal(nexts(), 2, '重新装填后同一段还能再切一次');
});

test('speedrun truncates a chorus that runs past the track end', async (t) => {
  withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([{ start: 0.9, end: 1.5 }]);
  h.snapshot.positionMs = 1000;
  await h.patch({ speedrun: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  assert.deepEqual(seekTargets(h), [54000]);
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  h.snapshot.positionMs = 59000;
  tick();
  assert.equal(callsOf(h, 'next').length, 0);
  h.snapshot.positionMs = 60000;
  tick();
  assert.equal(callsOf(h, 'next').length, 1, '结束点被截断到曲目时长');
});

test('an MV binding pauses both speedrun jumps and skips', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([{ start: 0.6, end: 0.9 }]);
  h.snapshot.positionMs = 5000;
  await h.patch({ speedrun: true, mvAudio: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  assert.ok(seekTargets(h).length >= 1);
  h.commands.get('miaomiao.mvAudio')();
  assert.equal(h.ctx.ui.state.mvActive, true, 'MV 已绑定');
  h.playerCalls.length = 0;
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  clock.advance(1000);
  tick();
  h.snapshot.positionMs = 55000;
  clock.advance(1000);
  tick();
  assert.deepEqual(h.playerCalls, [], 'MV 音轨时间轴不同：绑定期间不跳转也不切歌');
});

test('the MV resolver returns deduped capped urls and match gates quality and effect', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ mvAudio: true });
  const requested = [];
  h.ctx.kugou.request = (name, args) => {
    requested.push({ name, args });
    if (name === 'songMv')
      return operation([
        {
          audio_fallback_eligible: true,
          duration_ms: 200000,
          recommendation_code: 7,
          sources: [
            { hash: 'h264a', codec: 'H.264', width: 1920, height: 1080, size_bytes: 10 },
            { hash: 'h264b', codec: 'H.264', width: 1280, height: 720, size_bytes: 10 },
            { hash: 'h265c', codec: 'H.265', width: 1920, height: 1080, size_bytes: 10 },
            { hash: 'mkvd', codec: 'MKV', width: 1920, height: 1080, size_bytes: 10 },
            { hash: 'h264e', codec: 'H.264', width: 640, height: 360, size_bytes: 10 },
          ],
        },
        // 不可兜底的候选不参与排序。
        {
          audio_fallback_eligible: false,
          duration_ms: 200000,
          recommendation_code: 99,
          sources: [{ hash: 'never' }],
        },
      ]);
    if (name === 'videoUrl')
      return operation({
        url: 'https://v.example/' + args.hash,
        backup_urls: ['https://shared.example/x', 'https://alt.example/' + args.hash],
      });
    return operation(null);
  };
  h.commands.get('miaomiao.mvAudio')();
  const resolver = h.audioSourceRegistrations.find(
    (entry) => entry.id === 'miaomiao-mv' && entry.handle.active,
  );
  assert.ok(resolver);
  const context = {
    track: { hash: 'a'.repeat(32), songId: '123' },
    quality: 'standard',
    effect: 'none',
    forceReload: false,
    request: { track: () => true },
  };
  assert.equal(resolver.definition.match({ ...context, effect: 'loudness' }), false);
  assert.equal(resolver.definition.match({ ...context, quality: 'hi_res' }), false);
  assert.equal(resolver.definition.match({ ...context, track: { hash: 'f'.repeat(32) } }), false);
  assert.equal(resolver.definition.match(context), true);

  const value = await resolver.definition.resolve(context);
  assert.equal(value.sourceKind, 'mv');
  assert.equal(value.urls.length, 6, '去重后仍然超出上限时截到 6 条');
  assert.equal(new Set(value.urls).size, 6);
  assert.equal(value.urls.filter((url) => url === 'https://shared.example/x').length, 1);
  assert.deepEqual(
    value.sources,
    value.urls.map((url) => ({ url, audioTrackId: 0 })),
  );
  assert.equal(
    requested.filter((entry) => entry.name === 'videoUrl').length,
    4,
    '候选哈希按编码顺序取前 4 个',
  );
  assert.equal(h.ctx.ui.state.mvActive, true, '成功解析不得解绑');
});

test('nextPreview fires once per track identity and state has no unread vipSpeedSource', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a', isCurrent: true },
    { title: 'B', artistText: 'b' },
  ]);
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  await h.patch({ nextPreview: true });
  // 发布进 state 却无人读取的键属于死代码：只保留 Settings.qml 真正用到的字段。
  assert.equal('vipSpeedSource' in h.ctx.ui.state, false);
  assert.equal(h.ctx.ui.state.vipSpeed, 1);
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));
  h.snapshot.positionMs = 58000;
  tick();
  assert.deepEqual(
    previews().map((entry) => entry.message),
    ['即将播放：B - b'],
  );
  clock.advance(1000);
  tick();
  assert.equal(previews().length, 1, '同一曲目只预告一次（宿主 clock.trackSeq 恒为 0，不可用）');
  h.snapshot.track = { id: 'track-2', hash: 'b'.repeat(32), songId: '456' };
  h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  clock.advance(1000);
  tick();
  assert.equal(previews().length, 2, '换歌后重新装填预告');
});

test('a stale dispose from an older session cannot freeze a freshly enabled session', async (t) => {
  const first = await makeHarness();
  await first.patch({ quickToBottom: true });
  assert.equal(first.activeContribution('quick-to-bottom').length, 1);
  const staleDispose = first.disposers.at(-1);
  assert.ok(staleDispose, 'activate 注册了 onDispose');

  const second = await makeHarness();
  t.after(() => second.dispose());
  // 宿主把旧一轮的 dispose 迟到地投递到新会话已启动之后。
  staleDispose();

  await second.patch({ quickToBottom: true, speedrun: true });
  assert.equal(second.activeContribution('quick-to-bottom').length, 1);
  assert.equal(second.activeContribution('speed-run').length, 1);
  assert.notEqual(second.commands.get('miaomiao.get')(), null);
});

test('设置面板按 qml/ 里真实存在的相对路径注册', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  assert.deepEqual(h.settingsRequests, ['qml/Settings.qml']);
});

test('a failed settings registration leaves no half-initialized session behind', async (t) => {
  const h = await makeHarness({ settings: { quickToBottom: true } }, { failSettings: true });
  assert.ok(h.activateError instanceof Error, '注册失败必须抛给宿主');
  // 会话当场作废：命令不再应答，也不能补注册任何东西。
  assert.equal(h.commands.get('miaomiao.get')(), null);
  const contributions = h.contributions.length;
  await h.patch({ quickToBottom: true });
  await h.reset();
  assert.equal(h.contributions.length, contributions, '失败会话不得再产生注册');
  assert.equal(h.activeContribution('quick-to-bottom').length, 0);

  const next = await makeHarness();
  t.after(() => next.dispose());
  await next.patch({ quickToBottom: true });
  assert.equal(next.activeContribution('quick-to-bottom').length, 1, '下一轮启用不受影响');
});

test('the MV reload replays the active queue row and only falls back to stop then play', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ mvAudio: true });

  h.ctx.playlist.snapshot = [{ active: true, count: 3, currentIndex: 2 }];
  h.playerCalls.length = 0;
  h.commands.get('miaomiao.mvAudio')();
  assert.deepEqual(
    h.playerCalls,
    [{ name: 'playIndex', index: 2 }],
    '有当前队列行时只重播该行（宿主 retry 同款路径），不得停播整首歌',
  );

  // 换一首才能重新绑定：setMvAudioActive 对已绑定的曲目是空操作。
  h.ctx.playlist.snapshot = [];
  h.snapshot.track = { id: 'track-2', hash: 'b'.repeat(32), songId: '456' };
  h.playerCalls.length = 0;
  h.commands.get('miaomiao.mvAudio')();
  // 兜底链是 then 串起来的，control('stop') 之后要等微任务才轮到 play()。
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    h.playerCalls.map((call) => call.name + (call.action ?? '')),
    ['controlstop', 'play'],
    '取不到队列行时先停后播；顺序颠倒会直接停在未加载的状态',
  );
});

// ── 单曲循环的一轮状态 ──
// 宿主在 LoopFile 下由 `restart_loop_if_enabled` 就地重启解码并跳过 playback-end
// （crates/echo-audio/src/lib.rs:1108-1112 与 :793-816：只有走 mark_playback_idle_after_end
// 才会 emit playback_end("eof")），EchoPluginPlayer.cpp:120 的 dispatch("ended") 于是永不触发；
// 同曲目也不会发 trackchange（revision = sourceRevision，EchoPluginPlayer.cpp:246 只在换源时变），
// previewShown 没有任何地方复位。下面三拍一组：尾部 → 回绕 → 再到尾部。
test('single-loop wrap re-arms the preview; manual seeks and other modes do not', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a', isCurrent: true },
    { title: 'B', artistText: 'b' },
  ]);
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  h.snapshot.playMode = 1;
  await h.patch({ nextPreview: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));
  const round = async (position) => {
    clock.advance(1000);
    h.snapshot.positionMs = position;
    tick();
  };

  await round(58000);
  // 单曲循环的下一位就是自己（settings.ts:160 与宿主 TrackTransitionController.cpp:227 同序）。
  assert.deepEqual(
    previews().map((entry) => entry.message),
    ['即将播放：A - a'],
  );
  await round(59800);
  assert.equal(previews().length, 1, '尾部相邻几拍不得重复预告');
  await round(400);
  await round(58200);
  assert.equal(previews().length, 2, '单曲循环第二轮必须能再预告一次');

  // 反向对照一：同一串位置放在列表循环下不得复位（列表循环由 ended 负责轮次）。
  h.snapshot.playMode = 0;
  await round(59900);
  await round(600);
  await round(58400);
  assert.equal(previews().length, 2, '非单曲循环的回绕判定不由插件负责');

  // 反向对照二：单曲循环里从末尾拖到中段不是回绕（开头窗口之外）。
  h.snapshot.playMode = 1;
  await round(59500);
  await round(30000);
  await round(58600);
  assert.equal(previews().length, 2, '手动 seek 到中段不得当成完播');

  // 反向对照三：中段 → 开头 这一对位置同样不是回绕——上一拍离末尾还远，
  // 只认「上一拍已在结尾窗口内」才复位（拖拽回开头不该白送一次预告）。
  await round(30000);
  await round(800);
  await round(58800);
  assert.equal(previews().length, 2, '中段拖回开头不是回绕');
});

// loopWrapped 的第一道门：时长必须大于两个结尾窗口，否则「末尾→开头」的手动回拖
// 与真回绕在位置上不可区分（短曲目的整条时间轴都落在两个窗口里）。
test('a track shorter than two lead windows never counts as wrapped', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a', isCurrent: true },
    { title: 'B', artistText: 'b' },
  ]);
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  h.snapshot.playMode = 1;
  h.snapshot.durationMs = 8_000;
  await h.patch({ nextPreview: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));
  const round = async (position) => {
    clock.advance(1000);
    h.snapshot.positionMs = position;
    tick();
  };

  await round(7_500);
  assert.equal(previews().length, 1, '短曲目照常预告');
  // 8s 曲目里 7500→300 这一对，位置特征与真回绕完全一致（上一拍在结尾窗口，本拍在开头窗口）。
  await round(300);
  await round(7_600);
  assert.equal(previews().length, 1, '时长不足两个窗口时不得按回绕复位');

  // 非恒真对照：将时长抬回 2×窗口之上，同一类「结尾 → 开头」跳变就应当被认作回绕。
  h.snapshot.durationMs = 60_000;
  await round(58_000);
  await round(400);
  await round(58_200);
  assert.equal(previews().length, 2, '时长达标后同样的位置跳变算回绕');
});

// armLoopRound 只写 previewShown：回绕那一拍被节流挡下时必须原样留在预览时戳上，
// 下一拍的 250ms 窗口仍从「上一次真正走完节流的时刻」算起。若回绕顺手清了时戳，
// 这层节流会改从回绕时刻重算，把第二次预告整整推后一个窗口。
test('the wrap reset leaves the preview throttle timestamp alone', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a', isCurrent: true },
    { title: 'B', artistText: 'b' },
  ]);
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  h.snapshot.playMode = 1;
  await h.patch({ nextPreview: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));
  const at = (offset, position) => {
    clock.advance(offset);
    h.snapshot.positionMs = position;
    tick();
  };

  at(1_000, 58_000);
  assert.equal(previews().length, 1);
  // 回绕落在节流窗口内：只复位轮次，不重置时戳。
  at(100, 400);
  assert.equal(previews().length, 1, '回绕当拍不弹预告');
  // 距上一条预告还差 10ms 才满窗口：时戳若被回绕组重写，这里必然被挡（窗口从回绕时刻重算）。
  at(140, 58_200);
  assert.equal(previews().length, 1, '窗口未满不得提前再弹');
  at(10, 58_300);
  assert.equal(previews().length, 2, '第二轮预告按原时戳准点到达');
});

// showPreview 用的是 timeupdate 事件自带的那份快照：桩里 ctx.player.snapshot 与事件负载本是
// 同一对象，这里故意把共享快照冻在 0，只有事件副本在走动。若改动成回落 player.snapshot，
// 位置永远读成 0 —— 既不预告，也认不出回绕。
test('preview accounting reads the event payload, not the shared snapshot', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a', isCurrent: true },
    { title: 'B', artistText: 'b' },
  ]);
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  h.snapshot.playMode = 1;
  h.snapshot.positionMs = 0;
  await h.patch({ nextPreview: true });
  const tick = (positionMs) =>
    h.latestPlayer('miaomiao-preview', 'timeupdate').callback({ ...h.snapshot, positionMs });
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));

  clock.advance(1000);
  tick(58_000);
  assert.equal(previews().length, 1, '位置只存在于事件副本里，必须照样预告');
  clock.advance(1000);
  tick(400);
  clock.advance(1000);
  tick(58_200);
  assert.equal(previews().length, 2, '回绕判定同样只由事件副本给出');
});

test('a same-track revision change keeps the speedrun binding (skip flag + seek budget)', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([{ start: 0.6, end: 0.9 }]);
  h.snapshot.positionMs = 5000;
  await h.patch({ speedrun: true });
  h.commands.get('miaomiao.speedrun')({ active: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const trackChange = () => h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  assert.deepEqual(seekTargets(h), [36000]);
  // 先把重试预算耗到上限，之后任何「重建绑定」都会把 seekAttempts 清零并立刻再跳一次。
  for (let index = 0; index < 3; index += 1) {
    clock.advance(1000);
    tick();
  }
  assert.equal(seekTargets(h).length, 3, '预算耗尽后不再发起');
  // 宿主 trackchange 的派发条件是 revision 变化（EchoPluginPlayer.cpp:543），
  // 同曲目换源/重发同样落在这里。
  trackChange();
  clock.advance(1000);
  tick();
  assert.equal(seekTargets(h).length, 3, '同曲目 trackchange 不得重建绑定并重新发起 seek');

  // 真换歌必须照旧重建：新曲目立刻拿到自己的跳转与预算。
  h.snapshot.track = { id: 'track-2', hash: 'b'.repeat(32), songId: '456' };
  trackChange();
  assert.deepEqual(seekTargets(h).slice(3), [36000], '换歌后立即为新曲目跳转');
  clock.advance(1000);
  h.snapshot.positionMs = 55000;
  tick();
  assert.equal(callsOf(h, 'next').length, 1, '新曲目高潮结束后切一次');
  trackChange();
  clock.advance(1000);
  tick();
  assert.equal(callsOf(h, 'next').length, 1, '同曲目 revision 变更不得复活 skipped');
  // 回到段起点之前才算新一轮（既有行为，证明上面不是恒真）。
  h.snapshot.positionMs = 5000;
  clock.advance(1000);
  tick();
  h.snapshot.positionMs = 55000;
  clock.advance(1000);
  tick();
  assert.equal(callsOf(h, 'next').length, 2, '重播同一段仍可再切');
});

// 上一条锁的是「同曲目换源不清预算」；这条锁它的对偶：MV 进/出是**插件自己**发起的整曲重播
// （reloadCurrentSource → playIndex），位置回到 0，必须重新装填，否则重试预算耗尽过的曲目
// 在 MV 往返之后再也跳不到高潮——那是本轮改动引入的新行为，不是宿主既有的。
test('进出 MV 的整曲重播让速刷重新装填，同曲目换源不会', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.ctx.player.climax = climaxModel([{ start: 0.6, end: 0.9 }]);
  h.snapshot.positionMs = 5000;
  await h.patch({ speedrun: true, mvAudio: true });
  h.ctx.playlist.snapshot = [{ active: true, count: 3, currentIndex: 2 }];
  h.commands.get('miaomiao.speedrun')({ active: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const trackChange = () => h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  assert.deepEqual(seekTargets(h), [36000]);
  for (let index = 0; index < 3; index += 1) {
    clock.advance(1000);
    tick();
  }
  assert.equal(seekTargets(h).length, 3, '重试预算已耗尽');

  // 进 MV：绑定成立后宿主按 playIndex 重播同一行 → 同曲目 trackchange、位置归零。
  h.commands.get('miaomiao.mvAudio')();
  assert.equal(h.ctx.ui.state.mvActive, true);
  h.snapshot.positionMs = 0;
  trackChange();
  // 出 MV：同样是插件发起的整曲重播。
  await h.patch({ mvAudio: false });
  assert.equal(h.ctx.ui.state.mvActive, false, '关闭开关已解除绑定');
  h.snapshot.positionMs = 0;
  trackChange();
  clock.advance(1000);
  tick();
  assert.deepEqual(
    seekTargets(h).slice(3),
    [36000],
    'MV 往返之后必须重新发起高潮跳转（绑定需重新装填）',
  );

  // 反向对照：紧接着的一次同曲目换源（不是插件发起的重播）仍旧不得清掉 skipped/预算。
  const seeks = seekTargets(h).length;
  h.snapshot.positionMs = 55000;
  tick();
  trackChange();
  clock.advance(1000);
  tick();
  assert.equal(seekTargets(h).length, seeks, '普通同曲目换源仍然不重建绑定');
});

test('伴唱多轨播放中拒绝切换 MV 音频，普通目录音源路径不变', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ mvAudio: true });
  h.ctx.playlist.snapshot = [{ active: true, count: 3, currentIndex: 2 }];
  h.snapshot.sourceKind = 'lanes';
  h.playerCalls.length = 0;
  h.commands.get('miaomiao.mvAudio')();
  assert.deepEqual(h.playerCalls, [], '不得用 reloadCurrentSource 把三条伴唱音轨顶成 MV');
  assert.equal(h.ctx.ui.state.mvActive, false, '不建立 MV 绑定');
  assert.deepEqual(
    h.toasts.map((entry) => [entry.level, entry.message, entry.options.durationMs]),
    [['info', '伴唱多轨播放中，暂不支持切换 MV 音频', 3000]],
  );

  // 反向对照：同一首歌在普通目录音源下照旧「绑定 + 重播当前行」，
  // 证明上面三条不是因为整条命令链坏掉才通过的。
  h.snapshot.sourceKind = 'catalog';
  h.commands.get('miaomiao.mvAudio')();
  assert.equal(h.ctx.ui.state.mvActive, true);
  assert.deepEqual(h.playerCalls, [{ name: 'playIndex', index: 2 }]);
  assert.equal(h.toasts.length, 1, '正常路径不新增提示');
});

// 这道门只在宿主真的上报了音源种类时才生效：sourceKind 是 0.1.16 才进 snapshot 的键
// （EchoPluginPlayer.cpp:460），更早的宿主给的是 undefined。缺字段必须当成「不是多轨」，
// 否则 MV 功能在旧宿主上整体失效。
test('宿主未上报 sourceKind 时 MV 切换照旧生效', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ mvAudio: true });
  h.ctx.playlist.snapshot = [{ active: true, count: 3, currentIndex: 2 }];
  delete h.snapshot.sourceKind;
  h.playerCalls.length = 0;
  h.commands.get('miaomiao.mvAudio')();
  assert.equal(h.ctx.ui.state.mvActive, true, '缺字段时照常建立绑定');
  assert.deepEqual(h.playerCalls, [{ name: 'playIndex', index: 2 }]);
  assert.equal(h.toasts.length, 0, '不得弹出多轨提示');
});

// ── 会员缓存的新鲜度与退避 ──

const settleMicrotasks = async (turns = 6) => {
  for (let index = 0; index < turns; index += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

test('会员信息永远拿不到 listening_speed 时按 TTL 退避，换账号与到期仍重新请求', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness({ settings: { completionExp: true } });
  t.after(() => h.dispose());
  const names = [];
  h.ctx.kugou.account = { loggedIn: true, userId: 'u-1' };
  h.ctx.kugou.request = (name) => {
    names.push(name);
    // 免费/降级账号：detail 有结构字段，userGradeInfo 里就是没有 listening_speed。
    if (name === 'userVipDetail') return operation({ user_type_code: 0 });
    return operation({});
  };
  const trackChange = () => h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  const before = { ...h.ctx.ui.state };
  trackChange();
  await settleMicrotasks();
  assert.deepEqual(names, ['userVipDetail', 'userGradeInfo'], '一轮只发这两个请求');
  // 旧判定要求 detail 与 listening_speed 同时到位，这类账号永远过不了 → 每次触发都重发。
  trackChange();
  trackChange();
  clock.advance(60_000);
  trackChange();
  await settleMicrotasks();
  assert.equal(names.length, 2, 'TTL 窗口内不得重发（换歌也只认 userId + 时间窗）');
  assert.equal(h.ctx.ui.state.vipSpeed, before.vipSpeed, '复用缓存不得改变识别出的倍速');
  assert.equal(h.ctx.ui.state.vipSpeedKnown, true);

  clock.advance(VIP_CACHE_TTL_MS);
  trackChange();
  await settleMicrotasks();
  assert.equal(names.length, 4, 'TTL 到期后照常刷新一次');

  h.ctx.kugou.account = { loggedIn: true, userId: 'u-2' };
  h.ctx.kugou.accountChanged.emit();
  await settleMicrotasks();
  assert.equal(names.length, 6, '换账号必须立即为新账号补发一轮');
});

test('两个会员请求全失败时在内存里退避，且不写盘、不改识别结果', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness({ settings: { completionExp: true } });
  t.after(() => h.dispose());
  let calls = 0;
  h.ctx.kugou.account = { loggedIn: true, userId: 'u-1' };
  h.ctx.kugou.request = () => {
    calls += 1;
    return { state: 3, errorCode: 'Unavailable', errorMessage: 'network down' };
  };
  const trackChange = () => h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  trackChange();
  await settleMicrotasks();
  assert.equal(calls, 2, '第一轮确实发了两个请求');
  assert.deepEqual(
    h.ioWrites.filter((entry) => entry.key === 'vip-cache'),
    [],
    '全失败不得把壳记录写到磁盘',
  );
  trackChange();
  trackChange();
  await settleMicrotasks();
  assert.equal(calls, 2, '持续失败也要按 TTL 退避，不能每首歌重发');
  // 壳记录必须解析出与「无缓存」完全相同的倍速：未知来源 + 1× 保守兜底。
  assert.equal(h.ctx.ui.state.vipSpeed, 1);
  assert.equal(h.ctx.ui.state.vipSpeedKnown, false);

  // 换账号仍然立刻重试：退避只针对同一个 userId。
  h.ctx.kugou.account = { loggedIn: true, userId: 'u-2' };
  h.ctx.kugou.accountChanged.emit();
  await settleMicrotasks();
  assert.equal(calls, 4, 'accountChanged 清空缓存后必须重试');

  // 有旧数据时壳必须逐字段复用：彻底失败只该换来退避，不该把已识别出的倍速打回未知。
  let failNow = false;
  const grade = { 'u-3': { listening_speed: 3 }, 'u-4': {} };
  h.ctx.kugou.request = (name) => {
    calls += 1;
    if (failNow) return { state: 3, errorCode: 'Unavailable', errorMessage: 'network down' };
    if (name === 'userGradeInfo') return operation(grade[h.ctx.kugou.account.userId] ?? {});
    return operation(h.ctx.kugou.account.userId === 'u-4' ? { user_type_code: 13 } : {});
  };
  const failRound = async (userId, expected, points) => {
    h.ctx.kugou.account = { loggedIn: true, userId };
    h.ctx.kugou.accountChanged.emit();
    await settleMicrotasks();
    assert.equal(h.ctx.ui.state.vipSpeed, expected, `${userId} 的成功轮先取到倍率`);
    const writesBefore = h.ioWrites.filter((entry) => entry.key === 'vip-cache').length;
    const callsBefore = calls;
    failNow = true;
    // 先让 TTL 到期，否则新鲜度闸门直接把这一轮挡住，测不到失败分支。
    clock.advance(VIP_CACHE_TTL_MS);
    h.snapshot.track = { id: 'track-' + userId, hash: 'd'.repeat(32), songId: '999' };
    trackChange();
    await settleMicrotasks();
    assert.equal(calls, callsBefore + 2, `${userId} 失败轮确实发了两个请求`);
    // 失败分支不推 setState，能观察 effectiveSpeed 的只有完播经验这一路（ended → 估算）。
    h.latestPlayer('miaomiao-ended', 'ended').callback(h.snapshot);
    assert.equal(
      h.toasts.filter((entry) => /经验值/.test(entry.message)).at(-1)?.message,
      experienceMessage(points),
      `${userId} 彻底失败后仍复用旧字段，不得打回 1× 兜底`,
    );
    assert.equal(
      h.ioWrites.filter((entry) => entry.key === 'vip-cache').length,
      writesBefore,
      '壳记录只写内存，不落盘',
    );
    h.snapshot.track = { id: 'track-' + userId + '-b', hash: 'e'.repeat(32), songId: '998' };
    trackChange();
    clock.advance(VIP_CACHE_TTL_MS - 1000);
    trackChange();
    await settleMicrotasks();
    assert.equal(calls, callsBefore + 2, `${userId} 失败后同样按 TTL 退避`);
    failNow = false;
  };
  // 来源一：userGradeInfo.listening_speed。丢掉它会把 3× 打回 1×（60s → 1 经验）。
  await failRound('u-3', 3, 3);
  // 来源二：userVipDetail 的会员结构（该账号没有 listening_speed）。丢掉 detail 同样打回 1×。
  await failRound('u-4', 1.5, 2);
});

// ── 完播经验与 FM 预测（只锁既有行为，不改产品代码）──

test('完播经验端到端：ended 出提示、时长取自快照、换账号后按新倍速重算', async (t) => {
  const h = await makeHarness({ settings: { completionExp: true } });
  t.after(() => h.dispose());
  const byUser = { 'u-1': 2, 'u-2': 3 };
  const names = [];
  h.ctx.kugou.account = { loggedIn: true, userId: 'u-1' };
  h.ctx.kugou.request = (name) => {
    names.push(name);
    if (name !== 'userGradeInfo') return operation({});
    return operation({ listening_speed: byUser[h.ctx.kugou.account.userId] });
  };
  assert.ok(h.latestPlayer('miaomiao-ended', 'ended'), 'completionExp 必须挂上 ended');
  const expToasts = () => h.toasts.filter((entry) => /经验值/.test(entry.message));
  const ended = () => h.latestPlayer('miaomiao-ended', 'ended').callback(h.snapshot);
  h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  await settleMicrotasks();
  assert.equal(h.ctx.ui.state.vipSpeed, 2, '当前账号的 listening_speed 参与估算');

  ended();
  assert.deepEqual(
    expToasts().map((entry) => [entry.level, entry.message, entry.options.durationMs]),
    [['success', experienceMessage(2), 3000]],
    '60s × 2 倍速 = 2 经验',
  );
  // 字面量锁：文案模板改了这里必须炸，不能只靠 experienceMessage 同义回算。
  assert.equal(expToasts().at(-1).message, '本次播放预计增加2经验值');

  // 审查项里「第二次 ended 必须静默（去重）」的前提被证伪：showCompletionExperience
  // 只读快照时长（entry.ts:428-438），activeTrack=null 根本不参与判定，插件端没有去重闸。
  // 宿主每首歌只在 eof 发一次 ended（crates/echo-audio/src/lib.rs:793-816），所以这里锁住
  // 既有行为「重复投递会重复提示」，而不是伪造一个不存在的去重。
  ended();
  assert.equal(expToasts().length, 2, '既有行为：重复 ended 仍会提示（无去重）');

  // 时长来源是快照优先，不是上一轮记住的曲目时长。
  h.snapshot.durationMs = 180_000;
  ended();
  assert.equal(expToasts().at(-1).message, '本次播放预计增加6经验值');
  h.snapshot.durationMs = 60_000;

  // 换账号：清缓存 → 立刻重发一轮 → 新倍率参与下一次完播。
  const beforeSwitch = names.length;
  h.ctx.kugou.account = { loggedIn: true, userId: 'u-2' };
  h.ctx.kugou.accountChanged.emit();
  await settleMicrotasks();
  assert.deepEqual(
    names.slice(beforeSwitch),
    ['userVipDetail', 'userGradeInfo'],
    'accountChanged 必须清空缓存并重新请求',
  );
  assert.equal(h.ctx.ui.state.vipSpeed, 3);
  ended();
  assert.equal(expToasts().at(-1).message, '本次播放预计增加3经验值');
});

test('私人 FM 的预告走 pickFmNext：随机模式照样预告，缓冲兜底跳过已在队列的行', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a', resourceId: 'a-1' },
    { title: 'B', artistText: 'b', resourceId: 'b-2' },
  ]);
  h.snapshot.personalFm = true;
  // 随机模式在普通队列里明确「不可预测」（settings.ts:163 直接 return null）。
  // FM 判定排在 playMode 之前（entry.ts:254-258），否则这里一条预告都不会有。
  h.snapshot.playMode = 2;
  await h.patch({ nextPreview: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));
  const round = (trackId, index) => {
    h.snapshot.track = { id: trackId, hash: 'c'.repeat(32), songId: '789' };
    h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: index }];
    clock.advance(1000);
    h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
    h.snapshot.positionMs = 58000;
    clock.advance(1000);
    tick();
  };

  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  h.snapshot.positionMs = 58000;
  tick();
  assert.deepEqual(
    previews().map((entry) => entry.message),
    ['即将播放：B - b'],
    'FM 下一位取队列后一行，且不受随机模式影响',
  );

  // 走到末行：队列里没有后一位，改从 fm.sideTracks 兜底；与队列行 resourceId 重合的
  // 缓冲条目（b-2）必须跳过，否则会把已经在队列里的歌再预告一次。
  h.snapshot.fm.sideTracks = [
    { id: 'b-2', title: 'dup', artist: 'd' },
    { id: 's-9', title: 'S', artist: 's' },
  ];
  round('track-2', 1);
  assert.deepEqual(
    previews().map((entry) => entry.message),
    ['即将播放：B - b', '即将播放：S - s'],
  );

  // 缓冲也空了 → 没有 hint：既不预告，也不烧掉本轮（下一条仍能预告）。
  h.snapshot.fm.sideTracks = [];
  round('track-3', 1);
  assert.equal(previews().length, 2, 'FM 无候选时保持静默');
  h.snapshot.fm.sideTracks = [{ id: 's-8', title: 'T', artist: 't' }];
  h.snapshot.personalFm = false;
  h.snapshot.playMode = 0;
  round('track-4', 1);
  assert.deepEqual(
    previews()
      .map((entry) => entry.message)
      .at(-1),
    '即将播放：A - a',
    '退出 FM 后回到列表循环的回绕预测，不再读 sideTracks',
  );

  // 兜底对照：宿主整张 fm map 都没给（0.1.15 及以前的 snapshot 形态）。公共夹具现在恒带
  // fm.sideTracks，不显式删掉就等于永远测不到 snapshot.fm?.sideTracks 的可选链那一侧。
  const before = previews().length;
  delete h.snapshot.fm;
  h.snapshot.personalFm = true;
  round('track-5', 1);
  assert.equal(previews().length, before, '缺整张 fm map 时按无候选处理，不得抛错');
  h.snapshot.personalFm = false;
  round('track-6', 1);
  assert.equal(previews().length, before + 1, '缺 fm map 不影响退出 FM 后的队列预测');
});

test('顺序播放到末行不预告；队列数据未就绪只推迟不烧轮次', async (t) => {
  const clock = withClock(t);
  const h = await makeHarness();
  t.after(() => h.dispose());
  h.setQueueRows([
    { title: 'A', artistText: 'a' },
    { title: 'B', artistText: 'b' },
  ]);
  // 宿主 PlayMode：0 列表循环、1 单曲循环、2 随机、3 顺序（PlaybackService.h:147-152）。
  h.snapshot.playMode = 3;
  await h.patch({ nextPreview: true });
  const tick = () => h.latestPlayer('miaomiao-preview', 'timeupdate').callback(h.snapshot);
  const previews = () => h.toasts.filter((entry) => /即将播放/.test(entry.message));

  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 1 }];
  h.snapshot.positionMs = 58000;
  tick();
  assert.equal(previews().length, 0, '顺序播放在末行会停下，不该预告');

  // 正向对照：同一轮里只把 currentIndex 挪回非末行就必须预告，
  // 证明上一条不是链路坏掉（时长/节流/注册）造成的恒真。
  h.ctx.playlist.snapshot = [{ active: true, count: 2, currentIndex: 0 }];
  clock.advance(1000);
  tick();
  assert.deepEqual(
    previews().map((entry) => entry.message),
    ['即将播放：B - b'],
  );

  // 换到新曲目 + 队列还没就绪（count 0 → 空行表）：同样只推迟。
  h.snapshot.track = { id: 'track-2', hash: 'b'.repeat(32), songId: '456' };
  clock.advance(1000);
  h.latestPlayer('miaomiao-track', 'trackchange').callback(h.snapshot);
  h.ctx.playlist.snapshot = [{ active: true, count: 0, currentIndex: 0 }];
  h.setQueueRows([]);
  clock.advance(1000);
  tick();
  assert.equal(previews().length, 1, '无候选时留到下一次 timeupdate');

  // 队列到达后同一轮照常预告。
  h.setQueueRows([{ title: 'C', artistText: 'c' }]);
  h.ctx.playlist.snapshot = [{ active: true, count: 1, currentIndex: 0 }];
  h.snapshot.playMode = 0;
  clock.advance(1000);
  tick();
  assert.deepEqual(
    previews().map((entry) => entry.message),
    ['即将播放：B - b', '即将播放：C - c'],
  );
});

// ── 桩自身的保真闸 ──
// 选择器、观察组、注册 id 这三道校验是写在测试桩里的宿主规则；规则本身写歪，依赖它的断言
// 就一起失真。下面直接对规则做正反例断言，宿主那几张表改了会先在这里红。

test('harness 的选择器校验照宿主 validSelector 的正反例', () => {
  for (const selector of [
    {},
    { role: 'scroll.container' },
    { key: 'lyricOffsetAction-0', surface: 'playback' },
    // 通配只允许出现在 role，且只能是 '*' 或单层前缀 'x.*'。
    { role: '*' },
    { role: 'playback.*' },
    { id: 'x'.repeat(1024) },
    { address: 'y'.repeat(8192) },
    { state: { scope: 'z'.repeat(1024) } },
    { id: 'x', state: { enabled: true, count: 3, ratio: 1.5, name: 'a' } },
    { parentOf: { role: 'popup.*' }, ancestor: { id: 'root' } },
  ])
    assert.equal(validSelector(selector), true, `宿主接受却被桩拒：${JSON.stringify(selector)}`);

  for (const [label, selector] of [
    ['未知键', { type: 'song.row' }],
    ['标量不是字符串', { id: 12 }],
    ['非 role 键带通配', { id: 'a*b' }],
    ['role 通配不在末尾', { role: 'playback*page' }],
    ['role 多个通配', { role: 'a.*.*' }],
    ['普通键超长', { id: 'x'.repeat(1025) }],
    ['address 超长', { address: 'y'.repeat(8193) }],
    ['state 不是 map', { state: [1, 2] }],
    ['state 空键名', { state: { '': 1 } }],
    ['state 非标量值', { state: { flag: { deep: 1 } } }],
    ['state 非有限数', { state: { n: Number.NaN } }],
    [
      'state 超 32 项',
      { state: Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['k' + i, 1])) },
    ],
    ['嵌套不是 map', { parentOf: 'x' }],
  ])
    assert.equal(validSelector(selector), false, `宿主拒绝却被桩放行：${label}`);

  // 有界递归：超过 8 层即判无效（EchoUiPartRegistry.cpp:617-619）。
  const nest = (levels) => {
    let node = { id: 'leaf' };
    for (let index = 0; index < levels; index += 1) node = { ancestor: node };
    return node;
  };
  assert.equal(validSelector(nest(8)), true);
  assert.equal(validSelector(nest(9)), false, '宿主的递归深度上限是 8');
});

test('harness 的选择器与 id 规则真的挂在注册链上，且不留影子记录', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());

  assert.equal(h.ctx.ui.parts.contribute('bad-selector', { type: 'song.row' }, {}), null);
  assert.equal(
    h.contributions.some((entry) => entry.id === 'bad-selector'),
    false,
    '被拒的注册不该进列表：否则 handle 为空时 activeContribution 直接抛 TypeError',
  );
  assert.equal(
    h.ctx.ui.parts.observeChanges('bad-group', { role: 'song.row' }, ['visibile'], () => {}, true),
    null,
  );
  assert.equal(
    h.partsObservations.some((entry) => entry.id === 'bad-group'),
    false,
  );
  assert.equal(
    h.ctx.ui.parts.observeChanges('bad-key', { typ: 'song.row' }, ['event'], () => {}, true),
    null,
  );
  // 非法 id：宿主在 registration() 里先校验再建注册（EchoPluginContext.cpp:209）。
  assert.equal(h.ctx.ui.parts.contribute('bad id', { role: 'song.row' }, {}), null);
  assert.equal(
    h.contributions.some((entry) => entry.id === 'bad id'),
    false,
  );
  assert.equal(
    h.ctx.player.on('bad id', 'trackchange', () => {}, true),
    null,
  );
  assert.equal(
    h.playerRegistrations.some((entry) => entry.id === 'bad id'),
    false,
  );
  assert.equal(h.ctx.player.audioSource.registerResolver('bad id', {}), null);
  assert.equal(
    h.audioSourceRegistrations.some((entry) => entry.id === 'bad id'),
    false,
  );
  assert.equal(h.ctx.ui.registerTitlebarActionDefinition('bad id', {}), null);
  assert.equal(
    h.titlebarActions.some((entry) => entry.id === 'bad id'),
    false,
  );

  // 正例仍然成功：证明上面那些 null 不是整条链坏掉造成的。
  assert.ok(h.ctx.ui.parts.contribute('good', { role: 'song.row' }, {}));
  assert.ok(h.ctx.ui.parts.observeChanges('good', { role: 'song.row' }, ['event'], () => {}, true));
  assert.ok(h.ctx.player.on('good', 'trackchange', () => {}, true));
});
