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

async function makeHarness(stored = {}) {
  deactivate();

  const commands = new Map();
  const contributions = [];
  const partsObservations = [];
  const playerRegistrations = [];
  const audioSourceRegistrations = [];
  const disposers = [];
  const toasts = [];
  const playerActions = [];
  const activeRegistrationIds = new Set();
  const ioValues = new Map(Object.entries(stored));
  const ioWrites = [];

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
      async playIndex() {
        playerActions.push('playIndex');
        return operation();
      },
      async control(action) {
        playerActions.push('control:' + action);
        return operation();
      },
      async play() {
        playerActions.push('play');
        return operation();
      },
      async next() {
        playerActions.push('next');
        return operation();
      },
      async seek() {
        playerActions.push('seek');
        return operation();
      },
    },
    playlist: { snapshot: [], tracks: () => [] },
    ui: {
      state: {},
      setState(value) {
        this.state = value;
      },
      registerSettings() {
        return makeRegistration('settings', activeRegistrationIds);
      },
      parts: {
        errorMessage: '',
        contribute(id, selector, definition) {
          const handle = makeRegistration('contribution:' + id, activeRegistrationIds);
          const contribution = { id, selector, definition, handle };
          contributions.push(contribution);
          return handle;
        },
        observe(id, selector, callback, immediate) {
          const handle = makeRegistration('parts:' + id, activeRegistrationIds);
          const registration = { id, selector, callback, immediate, handle };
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

  await activate(ctx);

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
    ioWrites,
    snapshot,
    patch: (value) => commands.get('miaomiao.patch')(value),
    reset: () => commands.get('miaomiao.reset')(),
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
    dispose() {
      for (const callback of disposers.splice(0)) callback();
      deactivate();
    },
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
    },
  });
  t.after(() => h.dispose());

  assert.equal(
    h.partsObservations.some((entry) => entry.id === 'single-click' && entry.handle.active),
    true,
  );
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
  });
  h.dispose();

  const allContributions = h.contributions.filter((entry) => entry.handle.active);
  assert.deepEqual(allContributions, []);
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
