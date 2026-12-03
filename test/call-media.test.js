'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TRUSTED_APP_ORIGIN,
  installCallMediaPolicy,
  isAllowedCallMediaCheck,
  isAllowedCallMediaRequest,
} = require('../src/permissions');
const { installDisplayCapture, SCREEN_SETTINGS_URL } = require('../src/display-capture');

const req = (permission, mediaTypes, url = TRUSTED_APP_ORIGIN) =>
  isAllowedCallMediaRequest(permission, { requestingUrl: url, mediaTypes });

test('calls may use the microphone, the camera, or both, from the HiveLogic site', () => {
  assert.equal(req('media', ['audio']), true);
  assert.equal(req('media', ['video']), true);
  assert.equal(req('media', ['audio', 'video']), true);
  assert.equal(isAllowedCallMediaCheck('media', TRUSTED_APP_ORIGIN, { mediaType: 'video' }), true);
  assert.equal(isAllowedCallMediaCheck('media', TRUSTED_APP_ORIGIN, { mediaType: 'audio' }), true);
});

test('screen capture is allowed only from the HiveLogic site', () => {
  assert.equal(req('display-capture', undefined), true);
  assert.equal(req('display-capture', undefined, 'https://example.com'), false);
  assert.equal(isAllowedCallMediaCheck('display-capture', TRUSTED_APP_ORIGIN, {}), true);
  assert.equal(isAllowedCallMediaCheck('display-capture', 'https://example.com', {}), false);
});

test('everything else is still refused: other sites, other permissions, unknown media', () => {
  assert.equal(req('media', ['audio'], 'https://example.com'), false);
  assert.equal(req('media', ['video'], 'https://hivelogic-live.vercel.app.evil.test'), false);
  assert.equal(req('media', ['audio'], 'file:///offline.html'), false);
  assert.equal(req('geolocation', ['audio']), false);
  assert.equal(req('notifications', ['audio']), false);
  assert.equal(req('media', ['audio', 'screen']), false);
  // A media request naming no kinds is how Electron asks for a screen share: allowed from the HiveLogic site (test below), refused elsewhere.
  assert.equal(req('media', [], 'https://example.com'), false);
  assert.equal(isAllowedCallMediaCheck('media', TRUSTED_APP_ORIGIN, {}), false);
});

test('the installed handlers answer once and fail closed', () => {
  let requestHandler;
  let checkHandler;
  installCallMediaPolicy({
    setPermissionRequestHandler(v) { requestHandler = v; },
    setPermissionCheckHandler(v) { checkHandler = v; },
  });
  const answers = [];
  requestHandler(null, 'media', (a) => answers.push(a), { requestingUrl: TRUSTED_APP_ORIGIN, mediaTypes: ['video'] });
  requestHandler(null, 'media', (a) => answers.push(a), { requestingUrl: 'https://example.com', mediaTypes: ['video'] });
  requestHandler(null, 'media', (a) => answers.push(a), null);
  assert.deepEqual(answers, [true, false, false]);
  assert.equal(checkHandler(null, 'media', TRUSTED_APP_ORIGIN, { mediaType: 'video' }), true);
  assert.equal(checkHandler(null, 'media', 'https://example.com', { mediaType: 'video' }), false);
});

// ---- screen sharing handler ---------------------------------------------------------------------------------
function share({ platform = 'darwin', status = 'granted', sources, response = 0, origin = TRUSTED_APP_ORIGIN, throwOn, windowLookupThrows = false, notes, chosen } = {}) {
  let handler;
  let options;
  const dialogs = [];
  const opened = [];
  installDisplayCapture(
    { setDisplayMediaRequestHandler(h, o) { handler = h; options = o; } },
    {
      platform,
      desktopCapturer: { getSources: async () => { if (throwOn === 'sources') throw new Error('x'); return sources || [{ id: 'screen:1', name: 'Entire screen' }]; } },
      dialog: { showMessageBox: async (_p, o) => { dialogs.push(o); return { response: typeof response === 'function' ? response(o) : response }; } },
      systemPreferences: { getMediaAccessStatus: () => status },
      shell: { openExternal: (u) => opened.push(u) },
      BrowserWindow: { getFocusedWindow: () => { if (windowLookupThrows) throw new TypeError('bad window'); return undefined; } },
      log: (m) => { if (notes) notes.push(m); },
      onScreenChosen: chosen ? (id) => chosen.push(id) : undefined,
    },
    TRUSTED_APP_ORIGIN
  );
  const run = () => new Promise((resolve) => handler({ frame: { url: origin } }, (v) => resolve(v)));
  return { run, dialogs, opened, options: () => options };
}

test('Share screen asks first, then shares the screen that was picked', async () => {
  const s = share({ sources: [{ id: 'screen:1', name: 'Screen 1' }, { id: 'screen:2', name: 'Screen 2' }], response: 1 });
  const out = await s.run();
  assert.deepEqual(out, { video: { id: 'screen:2', name: 'Screen 2' } });
  assert.equal(s.dialogs.length, 1);
  assert.deepEqual(s.dialogs[0].buttons, ['Screen 1', 'Screen 2', 'Cancel']);
});

test('one screen: a single "Share my screen" button; Cancel shares nothing', async () => {
  const yes = share({ response: 0 });
  assert.deepEqual(await yes.run(), { video: { id: 'screen:1', name: 'Entire screen' } });
  assert.deepEqual(yes.dialogs[0].buttons, ['Share my screen', 'Cancel']);
  const no = share({ response: 1 });
  assert.deepEqual(await no.run(), {});
});

test('the system picker is used where macOS offers it', () => {
  assert.deepEqual(share().options(), { useSystemPicker: true });
});

test('macOS with Screen Recording off: say so, open System Settings on request, share nothing', async () => {
  const s = share({ status: 'denied', response: 0 });
  assert.deepEqual(await s.run(), {});
  assert.match(s.dialogs[0].message, /Screen Recording/);
  assert.deepEqual(s.opened, [SCREEN_SETTINGS_URL]);
  const cancel = share({ status: 'denied', response: 1 });
  assert.deepEqual(await cancel.run(), {});
  assert.deepEqual(cancel.opened, []);
});

test('Windows skips the macOS check', async () => {
  const s = share({ platform: 'win32', status: 'denied', response: 0 });
  assert.deepEqual(await s.run(), { video: { id: 'screen:1', name: 'Entire screen' } });
});

test('another site, no screens, or an error: nothing is shared and no dialog is shown for the other site', async () => {
  const other = share({ origin: 'https://example.com' });
  assert.deepEqual(await other.run(), {});
  assert.equal(other.dialogs.length, 0);
  const none = share({ sources: [] });
  assert.deepEqual(await none.run(), {});
  const boom = share({ throwOn: 'sources' });
  assert.deepEqual(await boom.run(), {});
});

test('a failed window lookup never ends the share, and every step is written to the log', async () => {
  const notes = [];
  const s = share({ windowLookupThrows: true, response: 0, notes });
  assert.deepEqual(await s.run(), { video: { id: 'screen:1', name: 'Entire screen' } });
  assert.deepEqual(notes, ['screen share asked for', 'screen recording permission: granted', 'screens found: 1', 'screen share started, display unknown']);
  const denied = [];
  const d = share({ status: 'denied', response: 1, notes: denied });
  await d.run();
  assert.ok(denied.includes('screen recording permission: denied'));
  const failed = [];
  const f = share({ throwOn: 'sources', notes: failed });
  await f.run();
  assert.match(failed.at(-1), /^screen share failed: x$/);
});

// Checked in Electron 37 (2026-11-30): a screen share reaches the permission rule as a "media" request with NO media kinds, and the
// checks for camera and microphone can arrive with a blank origin and the page's address in the details. Both were refused, so Share
// did nothing and the camera could read as missing.
test('a screen share (a media request naming no kinds) is allowed from the HiveLogic site only', () => {
  assert.equal(req('media', []), true);
  assert.equal(req('media', [], 'https://evil.example'), false);
  assert.equal(req('media', ['audio', 'video']), true);
  assert.equal(req('media', ['audio', 'midi']), false);
});

test('a camera or microphone check with a blank origin reads the page address from the details', () => {
  const page = TRUSTED_APP_ORIGIN + '/#/hiveconnect';
  assert.equal(isAllowedCallMediaCheck('media', '', { mediaType: 'video', embeddingOrigin: page, requestingUrl: '' }), true);
  assert.equal(isAllowedCallMediaCheck('media', '', { mediaType: 'audio', embeddingOrigin: 'https://evil.example/', requestingUrl: '' }), false);
  assert.equal(isAllowedCallMediaCheck('media', '', { mediaType: 'video' }), false, 'no address anywhere is refused');
});

test('the screen that was picked is handed to the red border; a cancel or an unknown screen hands over nothing', async () => {
  const chosen = [];
  const s = share({ sources: [{ id: 'screen:0:0', name: 'Screen 1', display_id: '63050018' }, { id: 'screen:1:0', name: 'Screen 2', display_id: '2647068784' }], response: 0, chosen });
  await s.run();
  assert.deepEqual(chosen, [null, '63050018'], 'forgets the last share, then names the picked monitor');
  const second = [];
  await share({ sources: [{ id: 'screen:0:0', name: 'Screen 1', display_id: '63050018' }, { id: 'screen:1:0', name: 'Screen 2', display_id: '2647068784' }], response: 1, chosen: second }).run();
  assert.deepEqual(second, [null, '2647068784']);
  const cancelled = [];
  await share({ sources: [{ id: 'a', name: 'A', display_id: '1' }, { id: 'b', name: 'B', display_id: '2' }], response: 2, chosen: cancelled }).run();
  assert.deepEqual(cancelled, [null]);
  const unknown = [];
  await share({ response: 0, chosen: unknown }).run();
  assert.deepEqual(unknown, [null, null], 'a screen with no id: the border falls back to every monitor');
});

test('a border hook that throws never ends the share', async () => {
  let handler;
  installDisplayCapture(
    { setDisplayMediaRequestHandler(h) { handler = h; } },
    {
      platform: 'win32',
      desktopCapturer: { getSources: async () => [{ id: 's', name: 'Screen 1', display_id: '1' }] },
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      BrowserWindow: { getFocusedWindow: () => undefined },
      onScreenChosen: () => { throw new Error('border broke'); },
    },
    TRUSTED_APP_ORIGIN
  );
  const out = await new Promise((resolve) => handler({ frame: { url: TRUSTED_APP_ORIGIN } }, (v) => resolve(v)));
  assert.equal(out.video.id, 's');
});
