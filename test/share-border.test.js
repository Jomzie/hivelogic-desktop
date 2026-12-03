'use strict';

/**
 * Jomell, 2026-12-02: a red border around the screen while sharing the entire screen.
 *
 * Same honesty as test/screen-annotate.test.js: none of this renders a window. A red frame actually appearing over the desktop, and
 * actually being missing from what the viewers see, is something a person has to look at on a real share. What is testable here is what
 * decides it: one window per monitor, monitors changing under it, the lease that takes the border down when the page stops renewing,
 * every route out, who is allowed to command it, and that the window is built click-through, unfocusable and hidden from capture.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createShareBorder, LEASE_MS, RENEW_MS } = require('../src/share-border');

const DISPLAY_1 = { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 } };
const DISPLAY_2 = { id: 2, bounds: { x: -1920, y: -180, width: 1920, height: 1080 } };

function fakeScreen(displays) {
  const handlers = new Map();
  return {
    displays,
    getAllDisplays() { return this.displays.slice(); },
    on(name, fn) { handlers.set(name, (handlers.get(name) || []).concat(fn)); },
    removeListener(name, fn) { handlers.set(name, (handlers.get(name) || []).filter((f) => f !== fn)); },
    listeners(name) { return (handlers.get(name) || []).length; },
    emit(name) { for (const f of handlers.get(name) || []) f(); },
  };
}

function harness({ displays = [DISPLAY_1], failFor = null, target } = {}) {
  const screen = fakeScreen(displays);
  const built = [];
  const states = [];
  let timer = null;
  const fakeTimers = {
    setTimeout(fn, ms) { timer = { fn, ms, cleared: false }; return timer; },
    clearTimeout(t) { if (t) t.cleared = true; },
  };
  const border = createShareBorder({
    screen,
    createBorderWindow(plan) {
      if (failFor === plan.displayId) throw new Error('window failed');
      const win = { plan, destroyed: false, webContents: { id: 100 + built.length }, isDestroyed() { return this.destroyed; }, destroy() { this.destroyed = true; } };
      built.push(win);
      return win;
    },
    onStateChange: (s) => states.push(s.active),
    getTargetDisplayId: target === undefined ? undefined : () => target.id,
    setTimeout: fakeTimers.setTimeout,
    clearTimeout: fakeTimers.clearTimeout,
  });
  return { screen, border, built, states, fire: () => { const t = timer; if (t && !t.cleared) t.fn(); }, timer: () => timer };
}

test('one border window per monitor, negative virtual-desktop coordinates intact', () => {
  const h = harness({ displays: [DISPLAY_1, DISPLAY_2] });
  const r = h.border.set(true);
  assert.deepEqual(r, { ok: true, active: true, windows: 2 });
  assert.deepEqual(h.built.map((w) => w.plan), [
    { displayId: 1, x: 0, y: 0, width: 2560, height: 1440 },
    { displayId: 2, x: -1920, y: -180, width: 1920, height: 1080 },
  ]);
});

test('turning it off closes every window and reports it, and turning it off again is harmless', () => {
  const h = harness({ displays: [DISPLAY_1, DISPLAY_2] });
  h.border.set(true);
  assert.deepEqual(h.border.set(false), { ok: true, active: false, windows: 0 });
  assert.ok(h.built.every((w) => w.destroyed), 'no window is left behind');
  assert.deepEqual(h.border.set(false), { ok: true, active: false, windows: 0 });
  assert.deepEqual(h.states, [true, false], 'the state is reported once per change');
});

test('anything but an explicit true turns it off', () => {
  const h = harness();
  h.border.set(true);
  for (const v of [false, undefined, null, 1, 'true', {}]) {
    h.border.set(true);
    assert.equal(h.border.set(v).active, false, String(v));
  }
});

test('renewing keeps the same windows and pushes the lease out; it does not rebuild or re-announce', () => {
  const h = harness();
  h.border.set(true);
  const first = h.timer();
  h.border.set(true);
  h.border.set(true);
  assert.equal(h.built.length, 1, 'renewals do not make new windows');
  assert.equal(first.cleared, true, 'the old lease was replaced');
  assert.equal(h.timer().ms, LEASE_MS);
  assert.deepEqual(h.states, [true]);
  assert.ok(RENEW_MS * 3 <= LEASE_MS, 'three missed renewals take it down, not one');
});

test('when the renewals stop, the border takes itself down: it never outlives the share', () => {
  const h = harness({ displays: [DISPLAY_1, DISPLAY_2] });
  h.border.set(true);
  h.fire();
  assert.equal(h.border.state().active, false);
  assert.ok(h.built.every((w) => w.destroyed));
  assert.deepEqual(h.states, [true, false]);
});

test('a monitor plugged in while sharing gets a border, one unplugged loses its window, and none of it happens when off', () => {
  const h = harness({ displays: [DISPLAY_1] });
  h.screen.emit('display-added');
  assert.equal(h.built.length, 0, 'nothing is drawn while off');
  h.border.set(true);
  h.screen.displays = [DISPLAY_1, DISPLAY_2];
  h.screen.emit('display-added');
  assert.equal(h.border.state().windows, 2);
  h.screen.displays = [DISPLAY_2];
  h.screen.emit('display-removed');
  assert.equal(h.border.state().windows, 1);
  assert.equal(h.built[0].destroyed, true, 'the unplugged monitor\'s window is closed');
  h.screen.displays = [{ id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } }];
  h.screen.emit('display-metrics-changed');
  assert.equal(h.border.state().windows, 1);
  assert.equal(h.built.filter((w) => !w.destroyed).length, 1, 'a monitor that moved is redrawn, not doubled');
});

test('the listeners are removed when it stops, so a stopped border never reacts to a monitor change', () => {
  const h = harness();
  h.border.set(true);
  assert.equal(h.screen.listeners('display-added'), 1);
  h.border.set(false);
  for (const n of ['display-added', 'display-removed', 'display-metrics-changed']) assert.equal(h.screen.listeners(n), 0, n);
  h.screen.emit('display-added');
  assert.equal(h.built.length, 1);
});

test('one monitor failing to get a window does not stop the others', () => {
  const h = harness({ displays: [DISPLAY_1, DISPLAY_2], failFor: 1 });
  const r = h.border.set(true);
  assert.equal(r.ok, true);
  assert.equal(r.windows, 1);
});

test('a bad reading from the OS draws nothing and does not throw', () => {
  const h = harness({ displays: [null, { id: 3 }, { id: 4, bounds: { x: 0, y: 0, width: 10, height: 10 } }] });
  assert.deepEqual(h.border.set(true), { ok: true, active: true, windows: 0 });
});

test('only a border window of ours is recognised as ours', () => {
  const h = harness();
  h.border.set(true);
  assert.equal(h.border.ownsSender(h.built[0].webContents.id), true);
  assert.equal(h.border.ownsSender(9999), false);
});

/* ---- how main.js builds and drives it (source checks: Electron cannot run here) ---- */
const MAIN = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
const PRELOAD = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');

test('the window is click-through, never takes focus, sits above full-screen apps and is hidden from the capture', () => {
  const body = MAIN.slice(MAIN.indexOf('function buildBorderWindow'), MAIN.indexOf('function ensureShareBorder'));
  assert.match(body, /focusable: false/);
  assert.match(body, /transparent: true/);
  assert.match(body, /setIgnoreMouseEvents\(true\)/);
  assert.match(body, /setAlwaysOnTop\(true, 'screen-saver'\)/);
  assert.match(body, /setVisibleOnAllWorkspaces\(true, \{ visibleOnFullScreen: true \}\)/);
  assert.match(body, /setContentProtection\(true\)/);
  assert.match(body, /overlay', 'border\.html'/);
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'overlay', 'border.html')));
});

test('only the real HiveLogic page in the real main window may switch it on, and turning it off needs no service', () => {
  const body = MAIN.slice(MAIN.indexOf("ipcMain.handle('hl-share-border-set'"), MAIN.indexOf('/* ---- screen markup: from our own overlay windows ---- */'));
  assert.match(body, /if \(!trustedMainSender\(event\)\) return \{ ok: false, active: false, code: 'permission_denied' \}/);
  assert.match(body, /on !== true && !shareBorder/);
  assert.match(body, /ensureShareBorder\(\)\.set\(on === true\)/);
});

test('every way the app or the page can end takes the border down', () => {
  assert.ok((MAIN.match(/stopShareBorder\(\);/g) || []).length >= 4, 'closed, before-quit, will-quit and the navigation and crash handlers');
  assert.match(MAIN, /mainWindow\.webContents\.on\('did-start-navigation'/);
  assert.match(MAIN, /mainWindow\.webContents\.on\('render-process-gone', \(\) => stopShareBorder\(\)\)/);
  const closed = MAIN.slice(MAIN.indexOf("mainWindow.on('closed'"), MAIN.indexOf("mainWindow.on('closed'") + 1500);
  assert.match(closed, /stopShareBorder\(\)/);
});

test('the page gets a setShareBorder bridge that fails safe, and the packaged-preload check expects it', () => {
  assert.match(PRELOAD, /setShareBorder: async \(on\) => \{[\s\S]*?ipcRenderer\.invoke\('hl-share-border-set', on === true\)[\s\S]*?\{ ok: false, active: false \}/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'verify-packaged-preload.js'), 'utf8'), /includes\('setShareBorder'\)/);
});

test('with a picked screen, only that monitor gets a border', () => {
  const target = { id: 1 };
  const h = harness({ displays: [DISPLAY_1, DISPLAY_2], target });
  assert.deepEqual(h.border.set(true), { ok: true, active: true, windows: 1 });
  assert.equal(h.built[0].plan.displayId, 1);
  const other = harness({ displays: [DISPLAY_1, DISPLAY_2], target: { id: '2' } });
  other.border.set(true);
  assert.equal(other.built.length, 1);
  assert.equal(other.built[0].plan.displayId, 2, 'the id may arrive as text');
});

test('a screen that is not known, or no longer plugged in, falls back to every monitor', () => {
  for (const id of [null, '', '999']) {
    const h = harness({ displays: [DISPLAY_1, DISPLAY_2], target: { id } });
    assert.equal(h.border.set(true).windows, 2, 'target ' + JSON.stringify(id));
  }
});

test('picking a different screen while the border is up moves it, and refresh does nothing when no border is up', () => {
  const target = { id: 1 };
  const h = harness({ displays: [DISPLAY_1, DISPLAY_2], target });
  h.border.refresh();
  assert.equal(h.built.length, 0);
  h.border.set(true);
  target.id = 2;
  h.border.refresh();
  assert.equal(h.built.length, 2);
  assert.equal(h.built[0].destroyed, true);
  assert.equal(h.border.state().windows, 1);
});
