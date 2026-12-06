const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, dialog, Notification, nativeImage, Tray, Menu } = require('electron');
const {
  MODES,
  durationFor,
  remainingMs,
  startTimer,
  pauseTimer,
  resumeTimer,
  resetTimer,
  selectMode,
  finishSession,
  restoreTimerState,
  completionTime,
} = require('./timer');
const { createStore, sanitizeSettings } = require('./store');
const { dateKey, addFocusSession, buildStatistics } = require('./statistics');
const { createSessionRecord } = require('./session-history');
const { createHistoryCsv, createStatisticsCsv } = require('./csv-export');

const APP_ID = 'com.focus-tracker.desktop';
const ASSETS = path.join(__dirname, '..', 'assets');
const RENDERER = path.join(__dirname, '..', 'renderer', 'index.html');
const RENDERER_URL = pathToFileURL(RENDERER).href;
const DEFAULT_SOUND = path.join(ASSETS, 'faceit_accept_sound_epic_-8962405019821701368.mp3');
const HISTORY_PAGE_SIZE = 100;
const DASHBOARD = { width: 1160, height: 740, minWidth: 900, minHeight: 640 };
const MICRO = { width: 320, height: 52, minWidth: 208, minHeight: 38 };

let mainWindow = null;
let tray = null;
let store;
let data;
let tickHandle;
let shouldQuit = false;
let microMode = false;
let dashboardBounds;
let dashboardWasMaximized = false;
let pendingCompletion = null;
let rendererReady = false;
let runningSeconds;
let retryCompletionAt = 0;
let statisticsCache;
let recoveredFiles = [];

app.setAppUserModelId(APP_ID);
if (!app.isPackaged && process.env.FOCUS_TRACKER_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.FOCUS_TRACKER_USER_DATA_DIR));
}

function soundPath(fileName) {
  return path.join(app.getPath('userData'), 'sounds', fileName);
}

function snapshot(now = Date.now()) {
  const { settings, timer, activity } = data;
  const date = new Date(now);
  const day = dateKey(date);
  if (!statisticsCache || statisticsCache.day !== day || statisticsCache.activity !== activity) {
    statisticsCache = { day, activity, statistics: buildStatistics(activity, date), revision: (statisticsCache?.revision ?? 0) + 1 };
  }
  return {
    timer: { ...timer, remainingMs: remainingMs(timer, now) },
    statistics: statisticsCache.statistics,
    statisticsRevision: statisticsCache.revision,
    settings: {
      ...settings,
      soundAlertUrl: pathToFileURL(settings.soundAlertFile ? soundPath(settings.soundAlertFile) : DEFAULT_SOUND).href,
    },
    runtime: {
      packaged: app.isPackaged,
      platform: process.platform,
      windowMode: microMode ? 'micro' : 'dashboard',
      hidesOnClose: Boolean(tray) || process.platform === 'darwin',
      recoveredFiles,
    },
  };
}

function commit(changes) {
  const next = { ...data, ...changes };
  store.save(next);
  data = next;
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function publish(completedMode = null) {
  const current = snapshot();
  runningSeconds = Math.ceil(current.timer.remainingMs / 1000);
  if (completedMode) {
    if (!rendererReady) pendingCompletion = completedMode;
    else send('timer:complete', { ...current, completedMode });
  } else {
    send('timer:tick', current);
  }
  return current;
}

function showCompletionNotification(mode) {
  if (!data.settings.notifications || !Notification.isSupported()) return;
  const text = mode === 'focus'
    ? `Focus session ${data.timer.completedSessions} complete. ${data.timer.mode === 'longBreak' ? 'Your long break is ready.' : 'Take a short breather.'}`
    : 'Break complete. Your next focus session is ready.';
  try {
    new Notification({ title: 'Focus Tracker', body: text, icon: path.join(ASSETS, 'focus-mark.png'), silent: true }).show();
  } catch (error) {
    console.error('Desktop notification failed:', error);
  }
}

function completeIfDue(now, announce = true) {
  const { settings, timer, activity, history } = data;
  const timestamp = completionTime(timer, now);
  if (timestamp === null) return null;

  const completedAt = new Date(timestamp);
  const record = createSessionRecord(timer.mode, completedAt, durationFor(timer.mode, settings));
  const records = [record, ...history];
  if (history[0]?.completedAt > record.completedAt) {
    records.sort((left, right) => right.completedAt.localeCompare(left.completedAt));
  }
  commit({
    timer: finishSession(timer, settings),
    history: records,
    activity: timer.mode === 'focus' ? addFocusSession(activity, completedAt, record.durationMinutes) : activity,
  });
  retryCompletionAt = 0;
  if (announce) {
    updateTrayMenu();
    showCompletionNotification(timer.mode);
    publish(timer.mode);
  }
  return timer.mode;
}

const TIMER_COMMANDS = {
  start: (timer, now, settings) => timer.status === 'idle' ? startTimer(timer, now, settings) : timer,
  pause: pauseTimer,
  resume: resumeTimer,
  reset: (timer, _now, settings) => resetTimer(timer, settings),
  mode: (timer, _now, settings, mode) => selectMode(timer, mode, settings),
};
TIMER_COMMANDS.toggle = (timer, now, settings) => {
  const action = timer.status === 'running' ? 'pause' : timer.status === 'paused' ? 'resume' : 'start';
  return TIMER_COMMANDS[action](timer, now, settings);
};

function runCommand(action, value) {
  if (!Object.hasOwn(TIMER_COMMANDS, action)) throw new RangeError('Unknown timer command');
  if (action === 'mode' && !MODES.includes(value)) throw new RangeError('Unknown timer mode');
  const now = Date.now();
  const completedMode = completeIfDue(now);
  if (completedMode && action !== 'mode' && action !== 'reset') return snapshot(now);
  const timer = TIMER_COMMANDS[action](data.timer, now, data.settings, value);
  if (timer !== data.timer) commit({ timer });
  updateTrayMenu();
  return publish();
}

function applyLoginSetting() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  try {
    app.setLoginItemSettings({ openAtLogin: data.settings.launchAtLogin, path: app.getPath('exe') });
  } catch (error) {
    console.error('Could not update Windows startup setting:', error);
    send('state:error', 'Could not update Windows startup.');
  }
}

function runTrayCommand(action) {
  try {
    runCommand(action);
  } catch (error) {
    console.error('Tray action failed:', error);
    showWindow();
    send('state:error', 'Could not save the timer change.');
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const { status } = data.timer;
  const actionLabel = status === 'running' ? 'Pause timer' : status === 'paused' ? 'Resume timer' : 'Start timer';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Focus Tracker', enabled: false },
    { type: 'separator' },
    { label: actionLabel, click: () => runTrayCommand('toggle') },
    { label: 'Reset current session', click: () => runTrayCommand('reset') },
    { label: 'Show Focus Tracker', click: showWindow },
    { type: 'separator' },
    { label: 'Quit Focus Tracker', click: () => app.quit() },
  ]));
}

function showWindow() {
  if (!data || shouldQuit) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function setWindowMode(micro) {
  if (microMode === micro) return snapshot();
  if (micro) {
    dashboardBounds = mainWindow.getNormalBounds();
    dashboardWasMaximized = mainWindow.isMaximized();
    if (dashboardWasMaximized) mainWindow.unmaximize();
    mainWindow.setMinimumSize(MICRO.minWidth, MICRO.minHeight);
    mainWindow.setSize(MICRO.width, MICRO.height);
  } else {
    mainWindow.setMinimumSize(DASHBOARD.minWidth, DASHBOARD.minHeight);
    mainWindow.setBounds(dashboardBounds);
    if (dashboardWasMaximized) mainWindow.maximize();
  }
  microMode = micro;
  return publish();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    ...(microMode ? MICRO : DASHBOARD),
    show: false,
    frame: false,
    backgroundColor: '#111127',
    title: 'Focus Tracker',
    icon: path.join(ASSETS, 'focus-mark.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  mainWindow.setAlwaysOnTop(data.settings.alwaysOnTop, 'floating');
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.webContents.on('did-start-loading', () => { rendererReady = false; });
  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true;
    const completedMode = pendingCompletion;
    pendingCompletion = null;
    publish(completedMode);
  });
  mainWindow.on('close', (event) => {
    if (!shouldQuit && (tray || process.platform === 'darwin')) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    rendererReady = false;
    mainWindow = null;
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    rendererReady = false;
    console.error('Focus Tracker renderer exited:', details.reason);
  });
  mainWindow.loadFile(RENDERER).catch((error) => {
    console.error('Could not load Focus Tracker UI:', error);
    app.quit();
  });
}

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, 'focus-mark.png')).resize({ width: 16, height: 16 }));
    tray.setToolTip('Focus Tracker');
    tray.on('click', showWindow);
    updateTrayMenu();
  } catch (error) {
    console.error('Could not create the system tray icon:', error);
    tray?.destroy();
    tray = null;
  }
}

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame
      || event.senderFrame?.url !== RENDERER_URL) {
      throw new Error('Unexpected Focus Tracker IPC sender');
    }
    return listener(...args);
  });
}

function removeSound(fileName) {
  if (!fileName) return;
  try {
    fs.rmSync(soundPath(fileName), { force: true });
  } catch (error) {
    console.error('Could not remove unused alert sound:', error);
  }
}

function registerIpc() {
  handle('state:get', () => snapshot());
  handle('history:get', (page) => {
    if (!Number.isSafeInteger(page) || page < 0) throw new RangeError('Invalid history page');
    const { history } = data;
    const pageCount = Math.max(1, Math.ceil(history.length / HISTORY_PAGE_SIZE));
    const currentPage = Math.min(page, pageCount - 1);
    const start = currentPage * HISTORY_PAGE_SIZE;
    return { records: history.slice(start, start + HISTORY_PAGE_SIZE), page: currentPage, pageCount };
  });
  handle('history:clear', async () => {
    if (data.history.length === 0) return false;
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Clear History',
      message: 'Clear all session history?',
      detail: 'Your focus totals and streak will still be available in Statistics.',
      buttons: ['Cancel', 'Clear History'],
      defaultId: 0,
      cancelId: 0,
    });
    if (confirmation.response !== 1) return false;
    completeIfDue(Date.now());
    store.removeLegacyHistory();
    commit({ history: [] });
    return true;
  });
  handle('data:export', async (kind) => {
    if (kind !== 'history' && kind !== 'statistics') throw new RangeError('Unknown export type');
    const isHistory = kind === 'history';
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: `Export ${isHistory ? 'History' : 'Statistics'}`,
      defaultPath: path.join(app.getPath('documents'), `focus-tracker-${kind}-${dateKey(new Date())}.csv`),
      filters: [{ name: 'CSV file', extensions: ['csv'] }],
    });
    if (canceled || !filePath) return null;
    completeIfDue(Date.now());
    const csv = isHistory ? createHistoryCsv(data.history) : createStatisticsCsv(data.activity);
    await fs.promises.writeFile(filePath, csv, 'utf8');
    return path.basename(filePath);
  });
  handle('timer:command', (request) => {
    if (!request || typeof request.action !== 'string') throw new TypeError('Invalid timer command');
    return runCommand(request.action, request.value);
  });
  handle('settings:save', (submitted) => {
    if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) throw new TypeError('Invalid settings');
    completeIfDue(Date.now());
    const previous = data.settings;
    const settings = sanitizeSettings({ ...previous, ...submitted, soundAlertFile: previous.soundAlertFile });
    let timer = data.timer;
    if (durationFor(timer.mode, settings) !== durationFor(timer.mode, previous)) timer = resetTimer(timer, settings);
    if (settings.sessionsUntilLongBreak !== previous.sessionsUntilLongBreak) timer = { ...timer, focusInCycle: 0 };
    commit({ settings, timer });
    if (settings.launchAtLogin !== previous.launchAtLogin) applyLoginSetting();
    mainWindow.setAlwaysOnTop(settings.alwaysOnTop, 'floating');
    updateTrayMenu();
    return publish();
  });
  handle('sound:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a session alert sound',
      properties: ['openFile'],
      filters: [{ name: 'Audio files', extensions: ['wav', 'mp3', 'ogg', 'm4a'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;

    const sourcePath = result.filePaths[0];
    const extension = path.extname(sourcePath).toLowerCase();
    if (!['.wav', '.mp3', '.ogg', '.m4a'].includes(extension)) throw new TypeError('Unsupported alert sound format');
    const fileInfo = fs.statSync(sourcePath);
    if (!fileInfo.isFile() || fileInfo.size === 0 || fileInfo.size > 10 * 1024 * 1024) {
      throw new RangeError('Choose a nonempty audio file up to 10 MB');
    }

    const previous = data.settings.soundAlertFile;
    const fileName = `alert-${randomUUID()}${extension}`;
    fs.mkdirSync(path.dirname(soundPath(fileName)), { recursive: true });
    try {
      fs.copyFileSync(sourcePath, soundPath(fileName), fs.constants.COPYFILE_EXCL);
      commit({ settings: { ...data.settings, soundAlertFile: fileName } });
    } catch (error) {
      removeSound(fileName);
      throw error;
    }
    removeSound(previous);
    return publish();
  });
  handle('sound:reset', () => {
    const previous = data.settings.soundAlertFile;
    if (previous) {
      commit({ settings: { ...data.settings, soundAlertFile: null } });
      removeSound(previous);
    }
    return publish();
  });
  handle('window:action', (action) => {
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'close') mainWindow.close();
    else if (action === 'micro') return setWindowMode(true);
    else if (action === 'expand') return setWindowMode(false);
    else throw new RangeError('Unknown window action');
    return null;
  });
}

function beginTimerLoop() {
  tickHandle = setInterval(() => {
    const now = Date.now();
    if (now >= retryCompletionAt) {
      try {
        if (completeIfDue(now)) return;
      } catch (error) {
        console.error('Could not save the completed session:', error);
        if (!retryCompletionAt) send('state:error', 'Could not save the completed session. Retrying…');
        retryCompletionAt = now + 5000;
      }
    }
    const seconds = Math.ceil(remainingMs(data.timer, now) / 1000);
    if (seconds !== runningSeconds || dateKey(new Date(now)) !== statisticsCache?.day) publish();
  }, 250);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('window-all-closed', () => {
    if (!tray && process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', () => {
    shouldQuit = true;
    clearInterval(tickHandle);
  });
  app.on('will-quit', () => tray?.destroy());

  app.whenReady().then(() => {
    store = createStore(app.getPath('userData'));
    const saved = store.load();
    recoveredFiles = saved.recoveredFiles;
    const settings = saved.settings;
    if (settings.soundAlertFile && !fs.existsSync(soundPath(settings.soundAlertFile))) settings.soundAlertFile = null;
    const now = Date.now();
    data = { settings, timer: restoreTimerState(saved.timer, settings, now), activity: saved.activity, history: saved.history };
    pendingCompletion = completeIfDue(now, false);
    if (!pendingCompletion) commit({});
    applyLoginSetting();
    registerIpc();
    createTray();
    createWindow();
    beginTimerLoop();
    if (pendingCompletion) showCompletionNotification(pendingCompletion);
  }).catch((error) => {
    console.error('Focus Tracker could not start:', error);
    dialog.showErrorBox('Focus Tracker could not start', 'Check that the Focus Tracker data folder is readable and writable, then reopen the app.');
    app.quit();
  });
}
