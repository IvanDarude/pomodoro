(() => {
  'use strict';

  const STORAGE_KEY = 'pomodoro_presets_v2';
  const LEGACY_STORAGE_KEY = 'pomodoro_presets_v1';
  const NOTIFY_ENABLED_KEY = 'pomodoro_notify_enabled_v1';
  const NOTIFICATION_TAG = 'pomodoro-done';
  const NOTIFICATION_AUTO_CLOSE_MS = 5000;
  const DEFAULT_PRESETS = [60, 180, 300]; // total seconds: 1m, 3m, 5m
  const MIN_SECONDS = 1;
  const MAX_MINUTES = 180;
  const MAX_SECONDS = MAX_MINUTES * 60;
  const ALARM_DURATION_MS = 3000;
  const TICK_INTERVAL_MS = 100;
  const RING_RADIUS = 106;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
  const BASE_TITLE = '番茄鐘';

  // DOM references
  const appEl = document.getElementById('app');
  const ringProgressEl = document.getElementById('ringProgress');
  const statusLabelEl = document.getElementById('statusLabel');
  const timeDisplayEl = document.getElementById('timeDisplay');

  const idleControlsEl = document.getElementById('idleControls');
  const activeControlsEl = document.getElementById('activeControls');
  const ringingControlsEl = document.getElementById('ringingControls');

  const presetBtns = Array.from(document.querySelectorAll('.preset-btn'));
  const editBtn = document.getElementById('editBtn');
  const pauseResumeBtn = document.getElementById('pauseResumeBtn');
  const stopBtn = document.getElementById('stopBtn');
  const stopAlarmBtn = document.getElementById('stopAlarmBtn');

  const editModalEl = document.getElementById('editModal');
  const modalBackdropEl = document.getElementById('modalBackdrop');
  const editFormEl = document.getElementById('editForm');
  const presetMinInputs = [
    document.getElementById('inputMin0'),
    document.getElementById('inputMin1'),
    document.getElementById('inputMin2'),
  ];
  const presetSecInputs = [
    document.getElementById('inputSec0'),
    document.getElementById('inputSec1'),
    document.getElementById('inputSec2'),
  ];
  const editErrorEl = document.getElementById('editError');
  const notifyStatusEl = document.getElementById('notifyStatus');
  const notifyToggleBtn = document.getElementById('notifyToggleBtn');
  const testNotifyBtn = document.getElementById('testNotifyBtn');
  const testSoundBtn = document.getElementById('testSoundBtn');
  const resetDefaultsBtn = document.getElementById('resetDefaultsBtn');
  const cancelEditBtn = document.getElementById('cancelEditBtn');

  // App state
  let presets = loadPresets();
  let mode = 'idle'; // 'idle' | 'running' | 'paused' | 'ringing'
  let selectedSeconds = 0;
  let totalMs = 0;
  let remainingMs = 0;
  let endTimeMs = 0;
  let tickIntervalId = null;

  // Audio state
  let audioCtx = null;
  let activeNodes = [];
  let alarmTimeoutId = null;
  let isTestingSound = false;

  // Notification / Service Worker state
  let notifyEnabled = loadNotifyEnabled();
  let swRegistration = null;
  let notifyCloseTimeoutId = null;
  let activeFallbackNotification = null;

  // Screen Wake Lock
  let wakeLock = null;

  // Initialize SVG progress ring
  ringProgressEl.style.strokeDasharray = `${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`;
  ringProgressEl.style.strokeDashoffset = `${RING_CIRCUMFERENCE}`;

  function isValidTotalSeconds(value) {
    return Number.isInteger(value) && value >= MIN_SECONDS && value <= MAX_SECONDS;
  }

  function loadPresets() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          Array.isArray(parsed) &&
          parsed.length === 3 &&
          parsed.every((n) => typeof n === 'number' && isValidTotalSeconds(n))
        ) {
          return parsed;
        }
      }

      // Migrate legacy v1 presets stored in whole minutes
      const legacyRaw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacyRaw) {
        const legacyParsed = JSON.parse(legacyRaw);
        if (
          Array.isArray(legacyParsed) &&
          legacyParsed.length === 3 &&
          legacyParsed.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_MINUTES)
        ) {
          return legacyParsed.map((m) => m * 60);
        }
      }
    } catch {
      // Ignore storage read errors in restricted in-app browsers
    }
    return [...DEFAULT_PRESETS];
  }

  function savePresets(nextPresets) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(nextPresets));
    } catch {
      // Ignore storage write errors
    }
  }

  function isNotificationSupported() {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  function loadNotifyEnabled() {
    try {
      const raw = window.localStorage.getItem(NOTIFY_ENABLED_KEY);
      if (raw === '1') return true;
      if (raw === '0') return false;
    } catch {
      // Ignore storage read errors
    }
    return isNotificationSupported() && Notification.permission === 'granted';
  }

  function saveNotifyEnabled(enabled) {
    try {
      window.localStorage.setItem(NOTIFY_ENABLED_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage write errors
    }
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      const reg = await navigator.serviceWorker.register('./sw.js');
      swRegistration = reg;
      return reg;
    } catch {
      return null;
    }
  }

  async function getSwRegistration() {
    if (swRegistration) return swRegistration;
    if (!('serviceWorker' in navigator)) return null;
    try {
      const existing = await navigator.serviceWorker.getRegistration();
      if (existing) {
        swRegistration = existing;
        return existing;
      }
      const registered = await registerServiceWorker();
      if (registered) return registered;
      const ready = await navigator.serviceWorker.ready;
      swRegistration = ready;
      return ready;
    } catch {
      return null;
    }
  }

  async function clearPomodoroNotifications() {
    if (notifyCloseTimeoutId !== null) {
      clearTimeout(notifyCloseTimeoutId);
      notifyCloseTimeoutId = null;
    }

    if (activeFallbackNotification) {
      try {
        activeFallbackNotification.close();
      } catch {
        // Ignore
      }
      activeFallbackNotification = null;
    }

    try {
      const reg = await getSwRegistration();
      if (reg && reg.getNotifications) {
        const list = await reg.getNotifications({ tag: NOTIFICATION_TAG });
        list.forEach((notification) => notification.close());
      }
    } catch {
      // Ignore notification cleanup failures
    }
  }

  async function sendSystemNotification(title, body) {
    if (!isNotificationSupported() || Notification.permission !== 'granted') {
      return false;
    }

    if (notifyCloseTimeoutId !== null) {
      clearTimeout(notifyCloseTimeoutId);
      notifyCloseTimeoutId = null;
    }

    let sent = false;
    try {
      const reg = await getSwRegistration();
      if (reg && reg.showNotification) {
        await reg.showNotification(title, {
          body,
          icon: './icon.svg',
          badge: './icon.svg',
          tag: NOTIFICATION_TAG,
          renotify: true,
          vibrate: [300, 150, 300],
          silent: false,
        });
        sent = true;
      }
    } catch {
      // Fallback below
    }

    if (!sent) {
      try {
        if (activeFallbackNotification) {
          activeFallbackNotification.close();
        }
        activeFallbackNotification = new Notification(title, {
          body,
          icon: './icon.svg',
          tag: NOTIFICATION_TAG,
        });
        sent = true;
      } catch {
        // Notification blocked or unsupported in this context
      }
    }

    if (sent) {
      notifyCloseTimeoutId = window.setTimeout(() => {
        clearPomodoroNotifications();
      }, NOTIFICATION_AUTO_CLOSE_MS);
    }

    return sent;
  }

  function updateNotifyUI(customMessage, isError = false) {
    notifyStatusEl.classList.remove('is-active', 'is-error');
    notifyToggleBtn.classList.remove('is-enabled');

    if (!isNotificationSupported()) {
      notifyStatusEl.textContent = customMessage || '此瀏覽器不支援通知';
      notifyStatusEl.classList.add('is-error');
      notifyToggleBtn.textContent = '無法使用';
      notifyToggleBtn.disabled = true;
      testNotifyBtn.disabled = true;
      return;
    }

    notifyToggleBtn.disabled = false;
    testNotifyBtn.disabled = false;

    const permission = Notification.permission;
    if (permission === 'denied') {
      notifyStatusEl.textContent = customMessage || '已被封鎖，請到 Chrome 網站設定開啟';
      notifyStatusEl.classList.add('is-error');
      notifyToggleBtn.textContent = '已封鎖';
      return;
    }

    if (permission === 'granted' && notifyEnabled) {
      notifyStatusEl.textContent = customMessage || '已開啟（5 秒後自動清除）';
      notifyStatusEl.classList.add(isError ? 'is-error' : 'is-active');
      notifyToggleBtn.textContent = '關閉通知';
      notifyToggleBtn.classList.add('is-enabled');
      return;
    }

    notifyStatusEl.textContent = customMessage || '未開啟';
    if (isError) {
      notifyStatusEl.classList.add('is-error');
    }
    notifyToggleBtn.textContent = '開啟通知';
  }

  function formatTime(ms) {
    const totalSeconds = Math.ceil(Math.max(0, ms) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function formatDurationLabel(totalSeconds) {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    if (mins > 0 && secs === 0) return `${mins} 分鐘`;
    if (mins === 0) return `${secs} 秒`;
    return `${mins} 分 ${secs} 秒`;
  }

  function renderPresets() {
    presetBtns.forEach((btn, idx) => {
      const totalSec = presets[idx];
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      const valueEl = btn.querySelector('.preset-value');
      const unitEl = btn.querySelector('.preset-unit');

      if (valueEl && unitEl) {
        if (mins > 0 && secs === 0) {
          valueEl.textContent = String(mins);
          valueEl.classList.remove('is-mixed');
          unitEl.textContent = '分鐘';
        } else if (mins === 0) {
          valueEl.textContent = String(secs);
          valueEl.classList.remove('is-mixed');
          unitEl.textContent = '秒';
        } else {
          valueEl.textContent = `${mins}:${String(secs).padStart(2, '0')}`;
          valueEl.classList.add('is-mixed');
          unitEl.textContent = '分:秒';
        }
      }
      btn.setAttribute('aria-label', `開始 ${formatDurationLabel(totalSec)}計時`);
    });
  }

  function setRingProgress(fractionRemaining) {
    const clamped = Math.max(0, Math.min(1, fractionRemaining));
    const offset = RING_CIRCUMFERENCE * (1 - clamped);
    ringProgressEl.style.strokeDashoffset = `${offset}`;
  }

  function renderState() {
    appEl.classList.remove('is-running', 'is-paused', 'is-ringing');

    idleControlsEl.hidden = mode !== 'idle';
    activeControlsEl.hidden = mode !== 'running' && mode !== 'paused';
    ringingControlsEl.hidden = mode !== 'ringing';

    if (mode === 'idle') {
      statusLabelEl.textContent = '選擇計時';
      timeDisplayEl.textContent = '00:00';
      setRingProgress(0);
      document.title = BASE_TITLE;
      return;
    }

    if (mode === 'running') {
      appEl.classList.add('is-running');
      statusLabelEl.textContent = '倒數中';
      pauseResumeBtn.textContent = '暫停';
      const formatted = formatTime(remainingMs);
      timeDisplayEl.textContent = formatted;
      setRingProgress(totalMs > 0 ? remainingMs / totalMs : 0);
      document.title = `${formatted} - ${BASE_TITLE}`;
      return;
    }

    if (mode === 'paused') {
      appEl.classList.add('is-paused');
      statusLabelEl.textContent = '已暫停';
      pauseResumeBtn.textContent = '繼續';
      const formatted = formatTime(remainingMs);
      timeDisplayEl.textContent = formatted;
      setRingProgress(totalMs > 0 ? remainingMs / totalMs : 0);
      document.title = `已暫停 ${formatted} - ${BASE_TITLE}`;
      return;
    }

    if (mode === 'ringing') {
      appEl.classList.add('is-ringing');
      statusLabelEl.textContent = '時間到！';
      timeDisplayEl.textContent = '00:00';
      setRingProgress(0);
      document.title = `時間到！ - ${BASE_TITLE}`;
    }
  }

  // ---- Audio (Web Audio API beep generator) ----
  function getAudioContext() {
    if (!audioCtx) {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return null;
      audioCtx = new AudioContextCtor();
    }
    return audioCtx;
  }

  function unlockAudio() {
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      // Play a 1-sample silent buffer to unlock audio on Android WebView / Google App
      const buffer = ctx.createBuffer(1, 1, 22050);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
    } catch {
      // Ignore unlock failures on unsupported browsers
    }
  }

  function stopAlarmAudioOnly() {
    if (alarmTimeoutId !== null) {
      clearTimeout(alarmTimeoutId);
      alarmTimeoutId = null;
    }

    activeNodes.forEach(({ osc, gain }) => {
      try {
        osc.stop();
      } catch {
        // Oscillator may already have stopped
      }
      try {
        osc.disconnect();
      } catch {
        // Ignore
      }
      try {
        gain.disconnect();
      } catch {
        // Ignore
      }
    });
    activeNodes = [];

    try {
      if (navigator.vibrate) {
        navigator.vibrate(0);
      }
    } catch {
      // Ignore vibrate errors
    }

    if (isTestingSound) {
      isTestingSound = false;
      updateTestSoundButton();
    }
  }

  function playAlarm(onDone) {
    stopAlarmAudioOnly();

    try {
      if (navigator.vibrate) {
        // Continuous 3-second vibration
        navigator.vibrate(ALARM_DURATION_MS);
      }
    } catch {
      // Ignore vibrate errors
    }

    try {
      const ctx = getAudioContext();
      if (ctx) {
        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
        const startTime = ctx.currentTime + 0.02;
        const frequency = 987.77; // Crisp B5 timer beep
        const beepDuration = 0.12;
        const cycleOffsets = [0, 1.0, 2.0];
        const beepOffsets = [0, 0.2, 0.4];

        cycleOffsets.forEach((cycleOffset) => {
          beepOffsets.forEach((beepOffset) => {
            const t0 = startTime + cycleOffset + beepOffset;
            const t1 = t0 + beepDuration;

            const osc = ctx.createOscillator();
            const gain = ctx.createGain();

            osc.type = 'triangle';
            osc.frequency.setValueAtTime(frequency, t0);

            // Smooth envelope to avoid clicks/pops
            gain.gain.setValueAtTime(0.0001, t0);
            gain.gain.linearRampToValueAtTime(0.4, t0 + 0.012);
            gain.gain.setValueAtTime(0.4, t1 - 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, t1);

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.start(t0);
            osc.stop(t1 + 0.01);
            activeNodes.push({ osc, gain });
          });
        });
      }
    } catch {
      // Even if audio fails, keep the 3-second timer running so UI returns cleanly
    }

    alarmTimeoutId = window.setTimeout(() => {
      stopAlarmAudioOnly();
      if (typeof onDone === 'function') {
        onDone();
      }
    }, ALARM_DURATION_MS);
  }

  // ---- Screen Wake Lock ----
  async function acquireWakeLock() {
    if (!('wakeLock' in navigator) || mode !== 'running') return;
    if (wakeLock) return;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      wakeLock = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLock === sentinel) {
          wakeLock = null;
        }
      });
    } catch {
      // Wake Lock not supported or declined
    }
  }

  function releaseWakeLock() {
    if (!wakeLock) return;
    const current = wakeLock;
    wakeLock = null;
    try {
      current.release().catch(() => {});
    } catch {
      // Ignore
    }
  }

  // ---- Timer Controls ----
  function clearTick() {
    if (tickIntervalId !== null) {
      clearInterval(tickIntervalId);
      tickIntervalId = null;
    }
  }

  function tick() {
    if (mode !== 'running') return;
    remainingMs = Math.max(0, endTimeMs - Date.now());
    if (remainingMs <= 0) {
      triggerAlarm();
      return;
    }
    const formatted = formatTime(remainingMs);
    timeDisplayEl.textContent = formatted;
    setRingProgress(totalMs > 0 ? remainingMs / totalMs : 0);
    document.title = `${formatted} - ${BASE_TITLE}`;
  }

  function startTimer(seconds) {
    unlockAudio();
    stopAlarmAudioOnly();
    clearPomodoroNotifications();
    clearTick();

    selectedSeconds = seconds;
    totalMs = seconds * 1000;
    remainingMs = totalMs;
    endTimeMs = Date.now() + remainingMs;
    mode = 'running';
    renderState();

    tickIntervalId = window.setInterval(tick, TICK_INTERVAL_MS);
    acquireWakeLock();
  }

  function pauseTimer() {
    if (mode !== 'running') return;
    remainingMs = Math.max(0, endTimeMs - Date.now());
    clearTick();
    releaseWakeLock();
    if (remainingMs <= 0) {
      triggerAlarm();
      return;
    }
    mode = 'paused';
    renderState();
  }

  function resumeTimer() {
    if (mode !== 'paused') return;
    unlockAudio();
    endTimeMs = Date.now() + remainingMs;
    mode = 'running';
    renderState();

    clearTick();
    tickIntervalId = window.setInterval(tick, TICK_INTERVAL_MS);
    acquireWakeLock();
  }

  function resetToIdle(shouldClearNotification = true) {
    clearTick();
    stopAlarmAudioOnly();
    releaseWakeLock();
    if (shouldClearNotification) {
      clearPomodoroNotifications();
    }
    mode = 'idle';
    totalMs = 0;
    remainingMs = 0;
    endTimeMs = 0;
    renderState();
  }

  function triggerAlarm() {
    clearTick();
    releaseWakeLock();
    mode = 'ringing';
    remainingMs = 0;
    renderState();

    if (notifyEnabled && isNotificationSupported() && Notification.permission === 'granted') {
      const labelSec = selectedSeconds > 0 ? selectedSeconds : Math.max(1, Math.round(totalMs / 1000));
      sendSystemNotification('番茄鐘時間到！', `${formatDurationLabel(labelSec)}計時已完成`);
    }

    playAlarm(() => {
      if (mode === 'ringing') {
        resetToIdle(false);
      }
    });
  }

  // ---- Edit Modal ----
  function updateTestSoundButton() {
    if (isTestingSound) {
      testSoundBtn.textContent = '停止試聽';
      testSoundBtn.classList.add('is-testing');
    } else {
      testSoundBtn.textContent = '試聽鈴聲（3 秒）';
      testSoundBtn.classList.remove('is-testing');
    }
  }

  function showEditError(message) {
    editErrorEl.textContent = message;
    editErrorEl.hidden = false;
  }

  function clearEditError() {
    editErrorEl.textContent = '';
    editErrorEl.hidden = true;
  }

  function openEditModal() {
    clearEditError();
    presets.forEach((totalSec, idx) => {
      presetMinInputs[idx].value = String(Math.floor(totalSec / 60));
      presetSecInputs[idx].value = String(totalSec % 60);
    });
    updateTestSoundButton();
    updateNotifyUI();
    editModalEl.hidden = false;
  }

  function closeEditModal() {
    stopAlarmAudioOnly();
    clearEditError();
    editModalEl.hidden = true;
  }

  // ---- Event Listeners ----
  presetBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      if (mode !== 'idle') return;
      startTimer(presets[idx]);
    });
  });

  pauseResumeBtn.addEventListener('click', () => {
    if (mode === 'running') {
      pauseTimer();
    } else if (mode === 'paused') {
      resumeTimer();
    }
  });

  stopBtn.addEventListener('click', () => resetToIdle(true));
  stopAlarmBtn.addEventListener('click', () => resetToIdle(true));

  notifyToggleBtn.addEventListener('click', async () => {
    if (!isNotificationSupported()) return;

    if (Notification.permission === 'denied') {
      updateNotifyUI('已被封鎖，請到 Chrome 網站設定開啟', true);
      return;
    }

    if (Notification.permission !== 'granted') {
      try {
        const result = await Notification.requestPermission();
        if (result === 'granted') {
          notifyEnabled = true;
          saveNotifyEnabled(true);
          await registerServiceWorker();
          updateNotifyUI();
        } else if (result === 'denied') {
          updateNotifyUI('已被封鎖，請到 Chrome 網站設定開啟', true);
        } else {
          updateNotifyUI('尚未允許通知');
        }
      } catch {
        updateNotifyUI('無法要求通知權限', true);
      }
      return;
    }

    notifyEnabled = !notifyEnabled;
    saveNotifyEnabled(notifyEnabled);
    if (!notifyEnabled) {
      clearPomodoroNotifications();
    }
    updateNotifyUI();
  });

  testNotifyBtn.addEventListener('click', async () => {
    if (!isNotificationSupported()) return;

    if (Notification.permission === 'denied') {
      updateNotifyUI('已被封鎖，請到 Chrome 網站設定開啟', true);
      return;
    }

    if (Notification.permission !== 'granted') {
      try {
        const result = await Notification.requestPermission();
        if (result === 'denied') {
          updateNotifyUI('已被封鎖，請到 Chrome 網站設定開啟', true);
          return;
        }
        if (result !== 'granted') {
          updateNotifyUI('尚未允許通知');
          return;
        }
      } catch {
        updateNotifyUI('無法要求通知權限', true);
        return;
      }
    }

    notifyEnabled = true;
    saveNotifyEnabled(true);
    const sent = await sendSystemNotification(
      '番茄鐘測試通知',
      '手環震動就代表設定成功！5 秒後自動清除'
    );
    if (sent) {
      updateNotifyUI('已送出測試通知（5 秒後自動清除）');
    } else {
      updateNotifyUI('送出失敗，請確認瀏覽器通知權限', true);
    }
  });

  editBtn.addEventListener('click', openEditModal);
  cancelEditBtn.addEventListener('click', closeEditModal);
  modalBackdropEl.addEventListener('click', closeEditModal);

  [...presetMinInputs, ...presetSecInputs].forEach((input) => {
    input.addEventListener('focus', () => {
      input.select();
    });
  });

  resetDefaultsBtn.addEventListener('click', () => {
    clearEditError();
    DEFAULT_PRESETS.forEach((totalSec, idx) => {
      presetMinInputs[idx].value = String(Math.floor(totalSec / 60));
      presetSecInputs[idx].value = String(totalSec % 60);
    });
  });

  testSoundBtn.addEventListener('click', () => {
    if (isTestingSound) {
      stopAlarmAudioOnly();
      return;
    }
    unlockAudio();
    isTestingSound = true;
    updateTestSoundButton();
    playAlarm(() => {
      isTestingSound = false;
      updateTestSoundButton();
    });
  });

  editFormEl.addEventListener('submit', (event) => {
    event.preventDefault();
    const nextValues = [];

    for (let i = 0; i < presetMinInputs.length; i += 1) {
      const minRaw = presetMinInputs[i].value.trim();
      const secRaw = presetSecInputs[i].value.trim();
      const minVal = minRaw === '' ? 0 : Number(minRaw);
      const secVal = secRaw === '' ? 0 : Number(secRaw);

      if (!Number.isInteger(minVal) || minVal < 0 || minVal > MAX_MINUTES) {
        showEditError(`按鍵 ${i + 1} 的分鐘請輸入 0 到 ${MAX_MINUTES}。`);
        presetMinInputs[i].focus();
        return;
      }

      if (!Number.isInteger(secVal) || secVal < 0 || secVal > 59) {
        showEditError(`按鍵 ${i + 1} 的秒數請輸入 0 到 59。`);
        presetSecInputs[i].focus();
        return;
      }

      const totalSec = minVal * 60 + secVal;
      if (totalSec < MIN_SECONDS) {
        showEditError(`按鍵 ${i + 1} 的時間至少需為 1 秒。`);
        presetSecInputs[i].focus();
        return;
      }

      if (totalSec > MAX_SECONDS) {
        showEditError(`按鍵 ${i + 1} 最長不可超過 ${MAX_MINUTES} 分鐘。`);
        presetMinInputs[i].focus();
        return;
      }

      nextValues.push(totalSec);
    }

    presets = nextValues;
    savePresets(presets);
    renderPresets();
    closeEditModal();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !editModalEl.hidden) {
      closeEditModal();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (mode === 'running') {
        tick();
        acquireWakeLock();
      }
    }
  });

  // Initial render
  registerServiceWorker();
  renderPresets();
  renderState();
  updateNotifyUI();
})();
