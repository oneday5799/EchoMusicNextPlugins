import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activate,
  createController,
  switchable,
  trackKey,
} from '../plugins/cloud-priority/src/entry.ts';

const SWITCH_DELAYS_MS = [500, 700, 1500, 3000, 6000];
const RESOLVE_POLL_MS = 1000;
const MAX_RESOLVE_POLLS = 30;

// Host guards mirrored so subscriptions the real host would reject cannot pass
// here: EchoPluginPlayer::on accepts only these event names
// (EchoPluginPlayer.cpp:573-579) and EchoPluginContext::registration enforces
// the id pattern (EchoPluginContext.cpp:210).
const PLAYER_EVENTS = [
  'trackchange',
  'statechange',
  'play',
  'pause',
  'ended',
  'seek',
  'error',
  'timeupdate',
  'clock',
  'favoritechange',
  'climaxchange',
];
const REGISTRATION_ID = /^[a-zA-Z0-9_.-]{1,128}$/;

function baseSnapshot(overrides = {}) {
  return {
    hasTrack: true,
    loading: false,
    playing: true,
    sourceKind: 'catalog',
    track: { id: 'catalog:1', hash: 'ABC' },
    ...overrides,
  };
}

function mockHost(overrides = {}) {
  const snapshot = baseSnapshot(overrides);
  const timers = [];
  let switches = 0;
  const host = {
    snapshot: () => snapshot,
    switchToCloud: () => {
      switches += 1;
    },
    setTimer: (delayMs, callback) => {
      // The host replaces the registration under the same cycle id; the plugin
      // uses a single id, so disposing every pending timer is equivalent here.
      for (const timer of timers) timer.disposed = true;
      const registration = {
        delayMs,
        callback,
        disposed: false,
        dispose() {
          this.disposed = true;
        },
      };
      timers.push(registration);
      return registration;
    },
  };
  return {
    host,
    snapshot,
    switches: () => switches,
    pending: () => timers.filter((timer) => !timer.disposed).at(-1) ?? null,
    tick() {
      const timer = this.pending();
      assert.ok(timer, 'expected a pending timer');
      timer.callback();
      timer.disposed = true;
    },
  };
}

function activateHost(overrides = {}, activateFn = activate) {
  const m = mockHost(overrides);
  const subscriptions = new Map();
  const commands = new Map();
  const controls = [];
  const trackListeners = new Set();
  const cleanups = [];
  let snapshotReads = 0;
  let retired = false;
  const ctx = {
    player: {
      get snapshot() {
        snapshotReads += 1;
        return m.snapshot;
      },
      currentTrackChanged: {
        connect: (callback) => trackListeners.add(callback),
        disconnect: (callback) => trackListeners.delete(callback),
      },
      on(id, event, callback) {
        if (!REGISTRATION_ID.test(id) || !PLAYER_EVENTS.includes(event)) return null;
        subscriptions.get(id)?.dispose();
        const lease = {
          event,
          callback,
          active: true,
          dispose() {
            this.active = false;
          },
        };
        subscriptions.set(id, lease);
        return lease;
      },
      control(action, arguments_) {
        controls.push({ action, arguments: arguments_ });
        m.host.switchToCloud();
      },
    },
    onDispose(callback) {
      cleanups.push(callback);
    },
    setTimer(id, intervalMs, repeat, callback) {
      assert.equal(id, 'cycle');
      assert.equal(repeat, false);
      if (retired) return null; // the host rejects new registrations once retiring
      return m.host.setTimer(intervalMs, callback);
    },
    registerCommand(id, callback) {
      commands.set(id, callback);
    },
  };
  activateFn(ctx);
  return {
    ...m,
    controls,
    snapshotReads: () => snapshotReads,
    notifyTrack() {
      for (const callback of trackListeners) callback();
    },
    command: (id) => commands.get(id)(),
    emit(event) {
      for (const lease of subscriptions.values()) {
        if (lease.active && lease.event === event) lease.callback(m.snapshot);
      }
    },
    dispose() {
      retired = true;
      for (const lease of subscriptions.values()) lease.dispose();
      m.pending()?.dispose(); // host beginRetire: resources first, cleanup callbacks last
      for (const cleanup of cleanups.toReversed()) cleanup();
    },
  };
}

test('cloud priority only switches a resolved catalog track', () => {
  assert.equal(switchable(baseSnapshot()), true);
  assert.equal(switchable(baseSnapshot({ loading: true })), false);
  assert.equal(switchable(baseSnapshot({ hasTrack: false })), false);
  for (const sourceKind of ['cloud', 'local', 'mv', 'plugin', 'lanes'])
    assert.equal(switchable(baseSnapshot({ sourceKind })), false);
});

test('cloud priority identifies a track by ID and falls back to its hash', () => {
  assert.equal(trackKey(baseSnapshot()), 'catalog:1');
  assert.equal(trackKey(baseSnapshot({ track: { id: '', hash: 'ABC' } })), 'ABC');
});

test('the first switch waits out the stabilization window on a timer', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  assert.equal(m.switches(), 0);
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  for (let i = 0; i < 3; i += 1) controller.observe();
  assert.equal(m.switches(), 0);
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.tick();
  assert.equal(m.switches(), 1);
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[1]);
});

test('ignored switches retry only from the timer chain, never from player events', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  m.tick();
  assert.equal(m.switches(), 1);
  controller.observe();
  controller.observe();
  assert.equal(m.switches(), 1);
  for (let attempt = 1; attempt < SWITCH_DELAYS_MS.length; attempt += 1) {
    assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[attempt]);
    m.tick();
    assert.equal(m.switches(), attempt + 1);
  }
  assert.equal(m.pending(), null);
  controller.observe();
  assert.equal(m.switches(), SWITCH_DELAYS_MS.length);
});

test('a request that triggered a reload is never repeated', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  m.tick();
  assert.equal(m.switches(), 1);
  m.snapshot.loading = true;
  controller.observe();
  m.snapshot.loading = false;
  controller.observe();
  assert.equal(m.switches(), 1);
  assert.equal(m.pending(), null);
  controller.observe();
  assert.equal(m.switches(), 1);
});

test('reaching the cloud source stops the cycle', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  m.tick();
  assert.equal(m.switches(), 1);
  m.snapshot.sourceKind = 'cloud';
  controller.observe();
  assert.equal(m.switches(), 1);
  assert.equal(m.pending(), null);
});

test('the cloud source stops the cycle even while the host is still loading', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  m.tick();
  assert.equal(m.switches(), 1);
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[1]);
  m.snapshot.sourceKind = 'cloud';
  m.snapshot.loading = true;
  controller.observe();
  assert.equal(m.pending(), null);
  assert.equal(m.switches(), 1);
});

test('tracks resolved to other sources are left alone', () => {
  for (const sourceKind of ['local', 'mv', 'plugin', 'lanes']) {
    const m = mockHost({ sourceKind });
    const controller = createController(m.host);
    controller.observe();
    assert.equal(m.switches(), 0);
    assert.equal(m.pending(), null);
  }
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  m.tick();
  assert.equal(m.switches(), 1);
  m.snapshot.sourceKind = 'mv';
  m.tick();
  assert.equal(m.switches(), 1);
  assert.equal(m.pending(), null);
});

test('switching tracks restarts the cycle with a fresh budget', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  m.tick();
  m.tick();
  assert.equal(m.switches(), 2);
  m.snapshot.track = { id: 'catalog:2', hash: 'HASH2' };
  controller.observe();
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  for (let attempt = 0; attempt < SWITCH_DELAYS_MS.length; attempt += 1) {
    assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[attempt]);
    m.tick();
  }
  assert.equal(m.switches(), 2 + SWITCH_DELAYS_MS.length);
  assert.equal(m.pending(), null);
});

test('losing the track or an unidentifiable track resets watching', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  assert.equal(m.switches(), 0);
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.tick();
  assert.equal(m.switches(), 1);
  m.snapshot.hasTrack = false;
  controller.observe();
  assert.equal(m.pending(), null);
  m.snapshot.hasTrack = true;
  controller.observe();
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.tick();
  assert.equal(m.switches(), 2);

  const bare = mockHost({ track: { id: '', hash: '' } });
  const bareController = createController(bare.host);
  bareController.observe();
  assert.equal(bare.switches(), 0);
  assert.equal(bare.pending(), null);
});

test('a resolving track polls on its own budget, then switches after stabilization', () => {
  const m = mockHost({ loading: true });
  const controller = createController(m.host);
  controller.observe();
  assert.equal(m.switches(), 0);
  assert.equal(m.pending()?.delayMs, RESOLVE_POLL_MS);
  for (let i = 0; i < 10; i += 1) m.tick();
  assert.equal(m.switches(), 0);
  assert.equal(m.pending()?.delayMs, RESOLVE_POLL_MS);
  m.snapshot.loading = false;
  controller.observe();
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  for (let attempt = 0; attempt < SWITCH_DELAYS_MS.length; attempt += 1) {
    assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[attempt]);
    m.tick();
  }
  assert.equal(m.switches(), SWITCH_DELAYS_MS.length);
  assert.equal(m.pending(), null);
});

test('the resolve poll backstop gives up instead of running forever', () => {
  const m = mockHost({ loading: true });
  const controller = createController(m.host);
  controller.observe();
  for (let i = 0; i < MAX_RESOLVE_POLLS; i += 1) m.tick();
  assert.equal(m.pending(), null);
  assert.equal(m.switches(), 0);
  m.snapshot.loading = false;
  controller.observe();
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.tick();
  assert.equal(m.switches(), 1);
});

test('a fresh track refills the resolve-poll budget', () => {
  const m = mockHost({ loading: true });
  const controller = createController(m.host);
  controller.observe();
  for (let i = 0; i < 10; i += 1) m.tick(); // ten polls burned on the first track
  m.snapshot.track = { id: 'catalog:2', hash: 'HASH2' };
  controller.observe();
  for (let i = 0; i < 20; i += 1) m.tick(); // without a refill the budget hits zero here
  assert.equal(m.pending()?.delayMs, RESOLVE_POLL_MS);
  m.snapshot.loading = false;
  controller.observe();
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
});

test('apply issues one standalone switch on a switchable track', () => {
  const m = mockHost({ sourceKind: 'mv' });
  const controller = createController(m.host);
  controller.observe();
  assert.equal(m.switches(), 0);
  assert.equal(controller.apply(), 'mv');
  assert.equal(m.switches(), 0);
  m.snapshot.sourceKind = 'catalog';
  assert.equal(controller.apply(), 'catalog');
  assert.equal(m.switches(), 1);
  assert.equal(m.pending(), null);
});

test('a stabilization window consumed by a reload re-arms instead of stalling', () => {
  const m = mockHost({ loading: true });
  const controller = createController(m.host);
  controller.observe();
  for (let i = 0; i < MAX_RESOLVE_POLLS; i += 1) m.tick(); // poll budget spent
  assert.equal(m.pending(), null);
  m.snapshot.loading = false;
  controller.observe(); // arm the stabilization window
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.snapshot.loading = true; // the host re-resolves before it fires
  m.tick(); // the window fires during the reload
  assert.equal(m.pending(), null); // poll budget is gone
  m.snapshot.loading = false;
  controller.observe(); // must re-arm instead of stalling without a timer
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.tick();
  assert.equal(m.switches(), 1);
});

// Locks today's timing for the sibling case where the poll budget is still
// alive: the window burns during the reload, and the next poll tick switches
// directly without re-arming a full window. Split-timing is a known open
// question; revisit this case if the window semantics are unified.
test('a resolve poll switches directly when the window burned during a reload', () => {
  const m = mockHost();
  const controller = createController(m.host);
  controller.observe();
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  m.snapshot.loading = true; // the host re-resolves before the window fires
  m.tick();
  assert.equal(m.pending()?.delayMs, RESOLVE_POLL_MS); // the poll chain took over
  m.snapshot.loading = false;
  m.tick();
  assert.equal(m.switches(), 1);
  assert.equal(m.pending()?.delayMs, SWITCH_DELAYS_MS[1]);
});

test('activation works on host 0.1.16 without onPlayerChanged and preserves commands', (t) => {
  const h = activateHost({ sourceNoticeCode: 'cloud-not-ready', errorMessage: '' });
  t.after(() => h.dispose());
  assert.equal(h.switches(), 0);
  assert.equal(h.pending()?.delayMs, 500);
  h.tick();
  assert.deepEqual(h.controls, [{ action: 'quality', arguments: { value: 'cloud' } }]);
  assert.deepEqual(h.command('status'), {
    sourceKind: 'catalog',
    noticeCode: 'cloud-not-ready',
    errorMessage: '',
  });
  assert.deepEqual(h.command('apply'), { sourceKind: 'catalog' });
  assert.equal(h.switches(), 2);
});

test('currentTrackChanged starts a fresh cycle without requiring a statechange event', (t) => {
  const h = activateHost({ sourceKind: 'cloud' });
  t.after(() => h.dispose());
  assert.equal(h.pending(), null);
  h.snapshot.track = { id: 'catalog:2', hash: 'HASH2' };
  h.snapshot.sourceKind = 'catalog';
  h.notifyTrack();
  assert.equal(h.pending()?.delayMs, 500);
  assert.equal(h.switches(), 0);
  h.tick();
  assert.equal(h.switches(), 1);
});

test('statechange observes resolution without requiring a trackchange event', (t) => {
  const h = activateHost({ loading: true });
  t.after(() => h.dispose());
  assert.equal(h.pending()?.delayMs, 1000);
  h.snapshot.loading = false;
  h.emit('statechange');
  assert.equal(h.pending()?.delayMs, 500);
  h.tick();
  assert.equal(h.switches(), 1);
});

test('statechange observes reload fallback and cancels further cloud retries', (t) => {
  const h = activateHost();
  t.after(() => h.dispose());
  h.tick();
  assert.equal(h.switches(), 1);
  assert.equal(h.pending()?.delayMs, 700);
  h.snapshot.loading = true;
  h.emit('statechange');
  h.snapshot.loading = false;
  h.emit('statechange');
  assert.equal(h.pending(), null);
  h.emit('statechange');
  assert.equal(h.switches(), 1);
});

test('gapless adoption is observed through the track signal alone', (t) => {
  const h = activateHost({ sourceKind: 'cloud' });
  t.after(() => h.dispose());
  h.notifyTrack(); // first notification after adoption: still the cloud-resolved track
  assert.equal(h.pending(), null);
  h.snapshot.track = { id: 'catalog:2', hash: 'HASH2' };
  h.snapshot.sourceKind = 'catalog';
  h.notifyTrack();
  assert.equal(h.pending()?.delayMs, 500);
  h.tick();
  assert.deepEqual(h.controls, [{ action: 'quality', arguments: { value: 'cloud' } }]);
});

test('disposing activation disconnects direct track notifications', () => {
  const h = activateHost({ sourceKind: 'cloud' });
  h.dispose();
  const reads = h.snapshotReads();
  h.snapshot.track = { id: 'catalog:2', hash: 'HASH2' };
  h.snapshot.sourceKind = 'catalog';
  h.notifyTrack();
  assert.equal(h.snapshotReads(), reads);
  assert.equal(h.pending(), null);
  assert.equal(h.switches(), 0);
});

test('unrelated playback ticks do not read full snapshots or re-arm switching', (t) => {
  const h = activateHost({ sourceKind: 'cloud' });
  t.after(() => h.dispose());
  const reads = h.snapshotReads();
  h.emit('timeupdate');
  h.emit('clock');
  assert.equal(h.snapshotReads(), reads);
  assert.equal(h.pending(), null);
});

test('the published bundle activates like the tested entry', async (t) => {
  const bundle = await import('../plugins/cloud-priority/entry.mjs');
  for (const name of ['activate', 'createController', 'switchable', 'trackKey'])
    assert.equal(typeof bundle[name], 'function', `bundle is missing ${name}`);
  assert.equal(bundle.switchable(baseSnapshot()), true);
  assert.equal(bundle.trackKey(baseSnapshot()), 'catalog:1');
  const h = activateHost({}, bundle.activate);
  t.after(() => h.dispose());
  assert.equal(h.pending()?.delayMs, SWITCH_DELAYS_MS[0]);
  h.tick();
  assert.equal(h.switches(), 1);
  assert.equal(h.command('status').sourceKind, 'catalog');
});
