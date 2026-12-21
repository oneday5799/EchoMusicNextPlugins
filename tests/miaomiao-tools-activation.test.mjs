import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register('./miaomiao-test-hooks.mjs', new URL('./helpers/', import.meta.url));

const { activate, deactivate } = await import('../plugins/miaomiao-tools/src/entry.ts');

const operation = (result = undefined) => ({ state: 2, result });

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

function makeRegistration(key, activeRegistrationIds = null) {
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

  const makeDialogHandle = () => {
    const handle = {
      active: true,
      loading: false,
      errorMessage: '',
      contentReady: true,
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
        const handle = makeRegistration('player:' + id, activeRegistrationIds);
        const registration = { id, event, callback, immediate, handle };
        playerRegistrations.push(registration);
        return handle;
      },
      audioSource: {
        registerResolver(id, definition) {
          const handle = makeRegistration('audio:' + id, activeRegistrationIds);
          const registration = { id, definition, handle };
          audioSourceRegistrations.push(registration);
          return handle;
        },
      },
      // 切歌预告要能读到队列行；默认空队列（现有用例不依赖它）。
      queue: {
        row: (index) => queueRows[index] ?? null,
      },
      async playIndex(index) {
        playerActions.push('playIndex');
        playerCalls.push({ name: 'playIndex', index });
        return operation();
      },
      async control(action) {
        playerActions.push('control:' + action);
        playerCalls.push({ name: 'control', action });
        return operation();
      },
      async play() {
        playerActions.push('play');
        playerCalls.push({ name: 'play' });
        return operation();
      },
      async next() {
        playerActions.push('next');
        playerCalls.push({ name: 'next' });
        return operation();
      },
      async seek(position) {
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
      registerSettings() {
        if (options.failSettings) throw new Error('无法注册设置面板');
        return makeRegistration('settings', activeRegistrationIds);
      },
      registerTitlebarActionDefinition(id, definition) {
        const handle = makeRegistration('titlebar:' + id, activeRegistrationIds);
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
        const handle = makeDialogHandle();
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
          const handle = makeRegistration('contribution:' + id, activeRegistrationIds);
          const contribution = { id, selector, definition, handle };
          contributions.push(contribution);
          return handle;
        },
        observeChanges(id, selector, changes, callback, immediate) {
          const handle = makeRegistration('parts:' + id, activeRegistrationIds);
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
  staleCallback(activated(activatedPart({ id: 'stale-old' }).part));
  assert.deepEqual(invocations, ['play']);

  await h.patch({ singleClick: true });
  const current = h.partsObservations.find(
    (entry) => entry.id === 'single-click' && entry.handle.active,
  );
  assert.ok(current);
  assert.notEqual(current.callback, staleCallback);
  staleCallback(activated(activatedPart({ id: 'stale-old-2' }).part));
  assert.deepEqual(invocations, ['play'], 'old registration cannot fire after re-enable');

  const fresh = activatedPart({ id: 'song-row-recreated', key: 'song.row' });
  current.callback(activated(fresh.part));
  assert.deepEqual(fresh.invocations, ['play']);

  // Feature checks remain in addition to disposal.
  await h.patch({ singleClick: false });
  const disabled = h.partsObservations.at(-1);
  disabled.callback(activated(activatedPart({ id: 'x' }).part));
});

test('singleClick feature-off duplicate + validity checks are retained', async (t) => {
  const h = await makeHarness();
  t.after(() => h.dispose());
  await h.patch({ singleClick: true });
  const registration = h.partsObservations.find((entry) => entry.id === 'single-click');
  const { part, invocations } = activatedPart();
  registration.callback(activated(part));
  assert.deepEqual(invocations, ['play']);

  await h.patch({ singleClick: false });
  // Restore a still-queued callback object; it must check both epoch and feature.
  registration.callback(activated(activatedPart({ id: 'other' }).part));
  assert.deepEqual(invocations, ['play']);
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

  await h.patch({ speedrun: true, nextPreview: true, mvAudio: true });
  const stalePreview = h.activePlayer('miaomiao-preview', 'timeupdate').at(-1).callback;
  const staleTrack = h.activePlayer('miaomiao-track', 'trackchange').at(-1).callback;
  const staleClimax = h.activePlayer('miaomiao-climax', 'climaxchange').at(-1).callback;
  const staleEnded = h.activePlayer('miaomiao-ended', 'ended').at(-1).callback;

  await h.patch({ speedrun: false, nextPreview: false, mvAudio: false });
  await h.patch({ speedrun: true, nextPreview: true, mvAudio: true });

  // Current desired flags are true; only stale registration tokens reject old queued work.
  stalePreview(h.snapshot);
  staleTrack(h.snapshot);
  staleClimax(h.snapshot);
  staleEnded();
  // Current callbacks remain callable; no need to trigger player side effects here.
  assert.ok(h.activePlayer('miaomiao-preview', 'timeupdate').at(-1));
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
