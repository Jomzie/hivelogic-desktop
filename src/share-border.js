'use strict';

/**
 * A red border around the screen you are sharing (only that monitor when several are plugged in).
 *
 * Jomell, 2026-12-02: "whenever we share screen, for example i will share my entire screen, create a red border in my screen so that i
 * know that my screen is being shared."
 *
 * A web page cannot draw outside its own tab, so HiveConnect cannot do this alone. This app owns real OS windows, so while the page says
 * an entire-screen share is running, one frameless, transparent, click-through window sits over each monitor and paints a red frame.
 *
 * Two things make this different from the screen-markup sheets in screen-annotate.js, which it borrows the monitor maths from:
 *
 *   1. It is hidden from the capture. Marks drawn for the call are meant to be seen by everyone, so those windows are part of the
 *      shared picture. This border is for the presenter only: each window asks the OS to leave it out of screen capture
 *      (setContentProtection), so the people watching see a clean screen.
 *   2. It must never outlive the share. The page renews the border every few seconds. If the renewals stop (the page crashed, was
 *      reloaded, navigated away, or the call ended without saying so) the border takes itself down after LEASE_MS. A stuck red frame
 *      over somebody's screen that says "you are sharing" when they are not is a false alarm, which teaches people to ignore it.
 *
 * Like screen-annotate.js this file has no `require('electron')`: Electron is handed in by main.js, so the lifecycle (start, renew,
 * lease expiry, monitors plugged in or out, stop) is testable with fakes.
 */

const { overlayPlans } = require('./screen-annotate');

// The page renews every RENEW_MS; three missed renewals take the border down.
const RENEW_MS = 5000;
const LEASE_MS = 15000;

const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'];

function planKey(plan) {
  return [plan.displayId, plan.x, plan.y, plan.width, plan.height].join(':');
}

function createShareBorder(deps) {
  const { screen, createBorderWindow, onStateChange } = deps;
  // Which monitor is being shared (the id of the screen the person picked), or null when that is not known. Known: only that monitor gets a
  // frame. Not known, or no longer plugged in: every monitor does, so the warning is never missing.
  const getTargetDisplayId = typeof deps.getTargetDisplayId === 'function' ? deps.getTargetDisplayId : () => null;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const leaseMs = Number.isFinite(deps.leaseMs) && deps.leaseMs > 0 ? deps.leaseMs : LEASE_MS;

  let active = false;
  let leaseTimer = null;
  let listening = false;
  // key -> { win, plan }
  const windows = new Map();

  const note = () => {
    try { if (typeof onStateChange === 'function') onStateChange({ active }); } catch (_) { /* the page's state must never break the border */ }
  };

  function closeWindow(entry) {
    try { if (entry && entry.win && !(entry.win.isDestroyed && entry.win.isDestroyed())) entry.win.destroy(); } catch (_) { /* already gone */ }
  }

  function closeAll() {
    for (const entry of windows.values()) closeWindow(entry);
    windows.clear();
  }

  // One window per monitor as it is right now. Windows for monitors that changed or went away are closed; new ones are built.
  function sync() {
    let plans = [];
    try { plans = overlayPlans(screen.getAllDisplays()); } catch (_) { plans = []; }
    let target = null;
    try { target = getTargetDisplayId(); } catch (_) { target = null; }
    if (target != null && target !== '') {
      const only = plans.filter((p) => String(p.displayId) === String(target));
      if (only.length) plans = only;
    }
    const wanted = new Map(plans.map((p) => [planKey(p), p]));
    for (const [key, entry] of windows) {
      if (!wanted.has(key)) { closeWindow(entry); windows.delete(key); }
    }
    for (const [key, plan] of wanted) {
      if (windows.has(key)) continue;
      try {
        const win = createBorderWindow(plan);
        if (win) windows.set(key, { win, plan });
      } catch (_) { /* one monitor failing must not take the rest down */ }
    }
  }

  const onDisplaysChanged = () => { if (active) sync(); };

  function listen() {
    if (listening) return;
    listening = true;
    for (const name of DISPLAY_EVENTS) {
      try { screen.on(name, onDisplaysChanged); } catch (_) { /* a screen that cannot report changes is still drawn once */ }
    }
  }
  function unlisten() {
    if (!listening) return;
    listening = false;
    for (const name of DISPLAY_EVENTS) {
      try { screen.removeListener(name, onDisplaysChanged); } catch (_) { /* nothing to remove */ }
    }
  }

  function armLease() {
    if (leaseTimer) clearTimer(leaseTimer);
    leaseTimer = setTimer(() => { leaseTimer = null; stop(); }, leaseMs);
    if (leaseTimer && typeof leaseTimer.unref === 'function') leaseTimer.unref();
  }

  // Turn the border on, or renew it when it is already on. Safe to call every few seconds.
  function start() {
    const wasActive = active;
    active = true;
    listen();
    sync();
    armLease();
    if (!wasActive) note();
    return { ok: true, active: true, windows: windows.size };
  }

  function stop() {
    const wasActive = active;
    active = false;
    if (leaseTimer) { clearTimer(leaseTimer); leaseTimer = null; }
    unlisten();
    closeAll();
    if (wasActive) note();
    return { ok: true, active: false, windows: 0 };
  }

  return {
    set(on) { return on === true ? start() : stop(); },
    start,
    stop,
    // The picked screen changed while the border is up (a new share): redraw on the right monitor.
    refresh() { if (active) sync(); },
    state() { return { active, windows: windows.size }; },
    ownsSender(id) {
      for (const entry of windows.values()) {
        try { if (entry.win && entry.win.webContents && entry.win.webContents.id === id) return true; } catch (_) { /* gone */ }
      }
      return false;
    },
  };
}

module.exports = { LEASE_MS, RENEW_MS, DISPLAY_EVENTS, createShareBorder };
