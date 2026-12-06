const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DEFAULT_SETTINGS } = require('./timer');
const { sanitizeSessionHistory } = require('./session-history');

const BOOLEAN_KEYS = ['notifications', 'alwaysOnTop', 'soundAlerts', 'launchAtLogin'];
const MINUTE_KEYS = ['focusMinutes', 'shortBreakMinutes', 'longBreakMinutes'];
const SOUND_FILE_PATTERN = /^alert-[a-f0-9-]{36}\.(wav|mp3|ogg|m4a)$/i;
const SESSIONS_UNTIL_LONG_BREAK_MIN = 2;
const SESSIONS_UNTIL_LONG_BREAK_MAX = 8;
const MAX_ACTIVITY_DAYS = 20_000;

function sanitizeActivity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const entries = Object.entries(input)
    .filter(([key, day]) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !day || typeof day !== 'object' || Array.isArray(day)) return false;
      const parsedDate = new Date(`${key}T00:00:00.000Z`);
      return Number.isFinite(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === key;
    })
    .map(([key, day]) => [key, {
      completedSessions: Number.isSafeInteger(day.completedSessions) && day.completedSessions > 0 ? day.completedSessions : 0,
      focusMinutes: Number.isSafeInteger(day.focusMinutes) && day.focusMinutes > 0 ? day.focusMinutes : 0,
    }])
    .filter(([_key, day]) => day.completedSessions > 0 && day.focusMinutes > 0)
    .sort(([left], [right]) => right.localeCompare(left))
    .slice(0, MAX_ACTIVITY_DAYS);
  return Object.fromEntries(entries);
}

function numericSetting(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim()) return Number(value);
  return Number.NaN;
}

function sanitizeSettings(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const settings = { ...DEFAULT_SETTINGS, soundAlertFile: null };
  for (const key of MINUTE_KEYS) {
    const value = numericSetting(source[key]);
    if (Number.isFinite(value)) settings[key] = Math.min(120, Math.max(1, Math.round(value)));
  }
  const sessionsUntilLongBreak = numericSetting(source.sessionsUntilLongBreak);
  if (Number.isFinite(sessionsUntilLongBreak)) {
    settings.sessionsUntilLongBreak = Math.min(
      SESSIONS_UNTIL_LONG_BREAK_MAX,
      Math.max(SESSIONS_UNTIL_LONG_BREAK_MIN, Math.round(sessionsUntilLongBreak)),
    );
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof source[key] === 'boolean') settings[key] = source[key];
  }
  if (typeof source.soundAlertFile === 'string' && SOUND_FILE_PATTERN.test(source.soundAlertFile)) {
    settings.soundAlertFile = source.soundAlertFile;
  }
  return settings;
}

function writeJsonAtomically(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(data)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function backUpCorruptFile(filePath, recoveredFiles) {
  const backupPath = `${filePath}.corrupt-${randomUUID()}.bak`;
  fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
  recoveredFiles.push(path.basename(backupPath));
}

function readJson(filePath, parse, fallback, recoveredFiles) {
  try {
    return parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    backUpCorruptFile(filePath, recoveredFiles);
    return fallback;
  }
}

function stateFields(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError('Invalid app state');
  return {
    settings: sanitizeSettings(data.settings),
    timer: data.timer && typeof data.timer === 'object' && !Array.isArray(data.timer) ? data.timer : null,
    activity: sanitizeActivity(data.activity),
  };
}

function createStore(directory) {
  const filePath = path.join(directory, 'state.json');
  const legacySettingsPath = path.join(directory, 'settings.json');
  const legacyHistoryPath = path.join(directory, 'session-history.json');

  function load() {
    const recoveredFiles = [];
    const current = readJson(filePath, (data) => {
      const fields = stateFields(data);
      let history;
      try {
        history = sanitizeSessionHistory(data.history);
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        backUpCorruptFile(filePath, recoveredFiles);
        history = [];
      }
      return { ...fields, history };
    }, null, recoveredFiles);
    if (current) return { ...current, recoveredFiles };

    const defaults = stateFields({});
    if (recoveredFiles.length) return { ...defaults, history: [], recoveredFiles };
    const legacy = readJson(legacySettingsPath, stateFields, defaults, recoveredFiles);
    const history = readJson(legacyHistoryPath, sanitizeSessionHistory, [], recoveredFiles);
    return { ...legacy, history, recoveredFiles };
  }

  function save(data) {
    writeJsonAtomically(filePath, { settings: data.settings, timer: data.timer, activity: data.activity, history: data.history });
  }

  function removeLegacyHistory() {
    fs.rmSync(legacyHistoryPath, { force: true });
  }

  return { filePath, load, save, removeLegacyHistory };
}

module.exports = { createStore, sanitizeSettings, sanitizeActivity };
