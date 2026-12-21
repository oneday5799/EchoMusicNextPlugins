// plugins/cloud-priority/src/entry.ts
var SWITCH_DELAYS_MS = [500, 700, 1500, 3e3, 6e3];
var RESOLVE_POLL_MS = 1e3;
var MAX_RESOLVE_POLLS = 30;
function trackKey(snapshot) {
  return snapshot.track.id || snapshot.track.hash;
}
function switchable(snapshot) {
  return snapshot.hasTrack && !snapshot.loading && snapshot.sourceKind === "catalog";
}
function createController(host) {
  let watchedTrack = "";
  let requested = false;
  let reloaded = false;
  let attempt = 0;
  let polls = MAX_RESOLVE_POLLS;
  let stabilizing = false;
  let timer = null;
  function disposeTimer() {
    if (timer) {
      timer.dispose();
      timer = null;
    }
  }
  function schedule(delayMs) {
    timer = host.setTimer(delayMs, () => {
      timer = null;
      evaluate(true);
    });
  }
  function freshCycle(key) {
    disposeTimer();
    watchedTrack = key;
    requested = false;
    reloaded = false;
    attempt = 0;
    polls = MAX_RESOLVE_POLLS;
    stabilizing = false;
  }
  function evaluate(viaTick) {
    const snapshot = host.snapshot();
    if (!snapshot.hasTrack) {
      freshCycle("");
      return;
    }
    const key = trackKey(snapshot);
    if (!key) {
      freshCycle("");
      return;
    }
    if (key !== watchedTrack) freshCycle(key);
    if (snapshot.sourceKind === "cloud") {
      disposeTimer();
      return;
    }
    if (requested) {
      if (snapshot.loading) {
        reloaded = true;
        return;
      }
      if (reloaded || !switchable(snapshot)) {
        disposeTimer();
        return;
      }
    }
    if (switchable(snapshot)) {
      if (requested) {
        if (!viaTick) return;
        attempt += 1;
        if (attempt > SWITCH_DELAYS_MS.length) {
          disposeTimer();
          return;
        }
        host.switchToCloud();
        if (attempt < SWITCH_DELAYS_MS.length) schedule(SWITCH_DELAYS_MS[attempt]);
        else disposeTimer();
        return;
      }
      if (!stabilizing) {
        stabilizing = true;
        schedule(SWITCH_DELAYS_MS[0]);
        return;
      }
      if (!viaTick) {
        if (!timer) schedule(SWITCH_DELAYS_MS[0]);
        return;
      }
      stabilizing = false;
      requested = true;
      attempt = 1;
      host.switchToCloud();
      schedule(SWITCH_DELAYS_MS[1]);
      return;
    }
    if (!snapshot.loading && snapshot.sourceKind !== "catalog") {
      disposeTimer();
      return;
    }
    if (!timer && polls > 0) {
      polls -= 1;
      schedule(RESOLVE_POLL_MS);
    }
  }
  function apply() {
    const snapshot = host.snapshot();
    if (switchable(snapshot)) host.switchToCloud();
    return snapshot.sourceKind;
  }
  return { observe: () => evaluate(false), apply };
}
function activate(ctx) {
  const controller = createController({
    snapshot: () => ctx.player.snapshot,
    switchToCloud: () => {
      ctx.player.control("quality", { value: "cloud" });
    },
    setTimer: (delayMs, callback) => ctx.setTimer("cycle", delayMs, false, callback)
  });
  controller.observe();
  ctx.player.currentTrackChanged.connect(controller.observe);
  ctx.onDispose(() => ctx.player.currentTrackChanged.disconnect(controller.observe));
  ctx.player.on("cloud-priority-state", "statechange", controller.observe);
  ctx.registerCommand("apply", () => ({ sourceKind: controller.apply() }));
  ctx.registerCommand("status", () => {
    const snapshot = ctx.player.snapshot;
    return {
      sourceKind: snapshot.sourceKind,
      noticeCode: snapshot.sourceNoticeCode,
      errorMessage: snapshot.errorMessage
    };
  });
}
export {
  activate,
  createController,
  switchable,
  trackKey
};
