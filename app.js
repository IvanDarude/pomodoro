(() => {
  'use strict';

  const STORAGE_KEY = 'pomodoro_presets_v1';
  const DEFAULT_PRESETS = [1, 3, 5];
  const MIN_MINUTES = 1;
  const MAX_MINUTES = 180;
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
  const presetInputs = [
    document.getElementById('inputPreset0'),
    document.getElementById('inputPreset1'),
    document.getElementById('inputPreset2'),
  ];
  const editErrorEl = document.getElementById('editError');
  const testSoundBtn = document.getElementById('testSoundBtn');
  const resetDefaultsBtn = document.getElementById('resetDefaultsBtn');
  const cancelEditBtn = document.getElementById('cancelEditBtn');

  // App state
  let presets = loadPresets();
  let mode = 'idle'; // 'idle' | 'running' | 'paused' | 'ringing'
  let totalMs = 0;
  let remainingMs = 0;
  let endTimeMs = 0;
  let tickIntervalId = null;

  // Audio state
  let audioCtx = null;
  let activeNodes = [];
  let alarmTimeoutId = null;
  let isTestingSound = false;

  // Screen Wake Lock
  let wakeLock = null;

  // Initialize SVG progress ring
  ringProgressEl.style.strokeDasharray = `${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`;
  ringProgressEl.style.strokeDashoffset = `${RING_CIRCUMFERENCE}`;

  function isValidMinutes(value) {
    return Number.isInteger(value) && value >= MIN_MINUTES && value <= MAX_MINUTES;
  }

  function loadPresets() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [...DEFAULT_PRESETS];
      const parsed = JSON.parse(raw);
      if (
        Array.isArray(parsed) &&
        parsed.length === 3 &&
        parsed.every((n) => typeof n === 'number' && isValidMinutes(n))
      ) {
        return parsed;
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

  function formatTime(ms) {
    const totalSeconds = Math.ceil(Math.max(0, ms) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function renderPresets() {
    presetBtns.forEach((btn, idx) => {
      const mins = presets[idx];
      const valueEl = btn.querySelector('.preset-value');
      if (valueEl) valueEl.textContent = String(mins);
      btn.setAttribute('aria-label', `開始 ${mins} 分鐘計時`);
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
        // Three gentle vibration bursts matching the 3-second beep pattern
        navigator.vibrate([180, 120, 180, 420, 180, 120, 180, 420, 180, 120, 180]);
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

  function startTimer(minutes) {
    unlockAudio();
    stopAlarmAudioOnly();
    clearTick();

    totalMs = minutes * 60 * 1000;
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

  function resetToIdle() {
    clearTick();
    stopAlarmAudioOnly();
    releaseWakeLock();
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

    playAlarm(() => {
      if (mode === 'ringing') {
        resetToIdle();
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
    presetInputs.forEach((input, idx) => {
      input.value = String(presets[idx]);
    });
    updateTestSoundButton();
    editModalEl.hidden = false;
    window.setTimeout(() => {
      presetInputs[0].focus();
      presetInputs[0].select();
    }, 60);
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

  stopBtn.addEventListener('click', resetToIdle);
  stopAlarmBtn.addEventListener('click', resetToIdle);

  editBtn.addEventListener('click', openEditModal);
  cancelEditBtn.addEventListener('click', closeEditModal);
  modalBackdropEl.addEventListener('click', closeEditModal);

  resetDefaultsBtn.addEventListener('click', () => {
    clearEditError();
    presetInputs.forEach((input, idx) => {
      input.value = String(DEFAULT_PRESETS[idx]);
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

    for (let i = 0; i < presetInputs.length; i += 1) {
      const raw = presetInputs[i].value.trim();
      const num = Number(raw);
      if (raw === '' || !isValidMinutes(num)) {
        showEditError(`按鍵 ${i + 1} 請輸入 ${MIN_MINUTES} 到 ${MAX_MINUTES} 之間的整數分鐘。`);
        presetInputs[i].focus();
        return;
      }
      nextValues.push(num);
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
  renderPresets();
  renderState();
})();
