const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore, sanitizeSettings, sanitizeActivity } = require('../src/store');
const { createSessionRecord } = require('../src/session-history');

function withStore(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-tracker-'));
  try { run(createStore(directory), directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('a missing settings file loads usable defaults', () => {
  withStore((store) => {
    const data = store.load();
    assert.equal(data.settings.focusMinutes, 25);
    assert.equal(data.settings.alwaysOnTop, true);
    assert.equal(data.timer, null);
    assert.deepEqual(data.activity, {});
  });
});

test('daily focus activity survives a store reload', () => {
  withStore((store, directory) => {
    const activity = { '2026-10-31': { completedSessions: 3, focusMinutes: 75 } };
    store.save({ ...store.load(), activity });
    assert.deepEqual(createStore(directory).load().activity, activity);
  });
});

test('malformed daily activity is ignored and valid totals are sanitized', () => {
  assert.deepEqual(sanitizeActivity({
    '2026-02-30': { completedSessions: 1, focusMinutes: 25 },
    'not-a-date': { completedSessions: 2, focusMinutes: 50 },
    '2026-10-31': { completedSessions: '1', focusMinutes: 25 },
    '2026-10-30': { completedSessions: 2, focusMinutes: 50 },
  }), {
    '2026-10-30': { completedSessions: 2, focusMinutes: 50 },
  });
});

test('legacy settings, statistics, and history migrate together on save', () => {
  withStore((store, directory) => {
    const timer = { mode: 'focus', status: 'paused', remainingMs: 42_000 };
    const activity = { '2026-10-31': { completedSessions: 1, focusMinutes: 25 } };
    const history = [createSessionRecord('focus', new Date('2026-10-31T12:00:00.000Z'), 25 * 60_000)];
    fs.writeFileSync(path.join(directory, 'settings.json'), JSON.stringify({ settings: { focusMinutes: 40 }, timer, activity }));
    fs.writeFileSync(path.join(directory, 'session-history.json'), JSON.stringify(history));

    const loaded = store.load();
    assert.equal(loaded.settings.focusMinutes, 40);
    assert.deepEqual(loaded.timer, timer);
    assert.deepEqual(loaded.activity, activity);
    assert.deepEqual(loaded.history, history);
    store.save(loaded);

    assert.deepEqual(createStore(directory).load(), loaded);
    assert.equal(fs.existsSync(path.join(directory, 'settings.json')), true);
    assert.equal(fs.existsSync(path.join(directory, 'session-history.json')), true);
  });
});

test('clearing migrated history removes the legacy history copy and preserves statistics', () => {
  withStore((store, directory) => {
    const activity = { '2026-10-31': { completedSessions: 2, focusMinutes: 50 } };
    fs.writeFileSync(path.join(directory, 'session-history.json'), JSON.stringify([
      createSessionRecord('focus', new Date('2026-10-31T12:00:00.000Z'), 25 * 60_000),
    ]));
    assert.equal(store.load().history.length, 1);
    store.save(store.load());
    store.removeLegacyHistory();
    store.save({ ...store.load(), activity, history: [] });
    assert.equal(fs.existsSync(path.join(directory, 'session-history.json')), false);

    const loaded = createStore(directory).load();
    assert.deepEqual(loaded.history, []);
    assert.deepEqual(loaded.activity, activity);
  });
});

test('a missing history starts with an empty history', () => {
  withStore((store) => assert.deepEqual(store.load().history, []));
});

test('corrupt legacy history is backed up while usable settings and statistics are restored', () => {
  withStore((store, directory) => {
    const activity = { '2026-10-31': { completedSessions: 1, focusMinutes: 40 } };
    fs.writeFileSync(path.join(directory, 'settings.json'), JSON.stringify({ settings: { focusMinutes: 40 }, activity }));
    fs.writeFileSync(path.join(directory, 'session-history.json'), '{invalid json');
    const loaded = store.load();
    assert.deepEqual(loaded.history, []);
    assert.equal(loaded.settings.focusMinutes, 40);
    assert.deepEqual(loaded.activity, activity);
    assert.equal(loaded.recoveredFiles.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, loaded.recoveredFiles[0]), 'utf8'), '{invalid json');
  });
});

test('session history retains more than 500 records in newest-first order', () => {
  withStore((store) => {
    const history = Array.from({ length: 600 }, (_unused, index) => (
      createSessionRecord('focus', new Date(Date.UTC(2026, 9, 31, 12, index)), 25 * 60_000)
    ));
    store.save({ ...store.load(), history });
    assert.deepEqual(store.load().history, history.toReversed());
  });
});

test('invalid history in a state file is backed up without discarding the timer', () => {
  withStore((store, directory) => {
    const timer = { mode: 'focus', status: 'paused', remainingMs: 42_000 };
    const contents = JSON.stringify({ settings: { focusMinutes: 40 }, timer, history: null });
    fs.writeFileSync(store.filePath, contents);
    const loaded = store.load();
    assert.deepEqual(loaded.history, []);
    assert.deepEqual(loaded.timer, timer);
    assert.equal(loaded.recoveredFiles.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, loaded.recoveredFiles[0]), 'utf8'), contents);
  });
});

test('an interrupted atomic save leaves the previous state intact', (t) => {
  withStore((store, directory) => {
    const baseline = store.load();
    store.save(baseline);
    t.mock.method(fs, 'renameSync', () => { throw new Error('simulated interrupted save'); });
    assert.throws(() => store.save({ ...baseline, settings: { focusMinutes: 50 } }), /simulated interrupted save/);
    assert.deepEqual(store.load(), baseline);
    assert.deepEqual(fs.readdirSync(directory), ['state.json']);
  });
});

test('settings and timer state survive a store reload', () => {
  withStore((store, directory) => {
    store.save({ ...store.load(), settings: { focusMinutes: 40, notifications: false }, timer: { mode: 'focus', status: 'paused', remainingMs: 42_000 } });
    const loaded = createStore(directory).load();
    assert.equal(loaded.settings.focusMinutes, 40);
    assert.equal(loaded.settings.notifications, false);
    assert.equal(loaded.settings.shortBreakMinutes, 5);
    assert.equal(loaded.timer.remainingMs, 42_000);
  });
});

test('malformed settings are clamped and unknown keys are ignored', () => {
  const settings = sanitizeSettings({
    focusMinutes: 0,
    longBreakMinutes: 900,
    shortBreakMinutes: null,
    alwaysOnTop: 'yes',
    soundAlertFile: 'C:\\private\\sound.wav',
    surprise: true,
  });
  assert.equal(settings.focusMinutes, 1);
  assert.equal(settings.longBreakMinutes, 120);
  assert.equal(settings.shortBreakMinutes, 5);
  assert.equal(settings.alwaysOnTop, true);
  assert.equal(settings.soundAlertFile, null);
  assert.equal('surprise' in settings, false);
});

test('long-break interval defaults and clamps to two through eight sessions', () => {
  assert.equal(sanitizeSettings().sessionsUntilLongBreak, 4);
  assert.equal(sanitizeSettings({ sessionsUntilLongBreak: 1 }).sessionsUntilLongBreak, 2);
  assert.equal(sanitizeSettings({ sessionsUntilLongBreak: 99 }).sessionsUntilLongBreak, 8);
  assert.equal(sanitizeSettings({ sessionsUntilLongBreak: 'invalid' }).sessionsUntilLongBreak, 4);
});

test('a selected alert sound filename survives a store reload', () => {
  withStore((store, directory) => {
    const soundAlertFile = 'alert-12345678-1234-1234-1234-123456789abc.wav';
    store.save({ ...store.load(), settings: { soundAlerts: true, soundAlertFile } });
    assert.equal(createStore(directory).load().settings.soundAlertFile, soundAlertFile);
  });
});

test('corrupt saved data safely falls back to defaults', () => {
  withStore((store) => {
    fs.writeFileSync(store.filePath, '{not valid json');
    const loaded = store.load();
    assert.equal(loaded.settings.focusMinutes, 25);
    assert.equal(loaded.recoveredFiles.length, 1);
  });
});
