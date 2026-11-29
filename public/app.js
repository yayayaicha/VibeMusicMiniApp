/* ==========================================================================
   VibeMusic Telegram Mini App Client (Parity with Android VibeMusic v4.7.5)
   ========================================================================== */
(() => {
  'use strict';

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    try {
      tg.ready();
      tg.expand();
      if (tg.setHeaderColor) tg.setHeaderColor('#0b0b10');
      if (tg.setBackgroundColor) tg.setBackgroundColor('#0b0b10');
    } catch (_) {}
  }

  const EQ_PRESETS = {
    clean: [0, 0, 0, 0, 0],
    bass: [6.5, 4.0, 0, 1.5, 2.5],
    vocal: [-2.0, -0.5, 4.5, 3.5, 1.0],
    bright: [0, 0.5, 2.0, 4.5, 6.0],
    night: [3.0, 1.5, -1.0, -2.5, -3.5],
  };

  const EQ_FREQS = [60, 230, 910, 3600, 14000];
  const LOCAL_CACHE_KEY = 'vibemusic_tg_state_v2';

  const appState = {
    initData: tg && tg.initData ? tg.initData : '',
    verified: false,
    user: null,
    theme: 'violet',
    glass: { enabled: true, transparency: 0.45, blurPx: 28 },
    canvasEnabled: true,
    eqEnabled: true,
    eqPreset: 'clean',
    eqBands: [0, 0, 0, 0, 0],
    favorites: [],
    playlists: [],
    taste: { artists: {}, genres: {}, tokens: {}, skipped: [] },
    lyricSync: {},

    // Navigation
    activeTab: 0,
    activeLibSubtab: 0,
    activePlayerPage: 0,
    activePlaylistId: null,

    // Playback & Lists
    waveTracks: [],
    featuredTracks: [],
    homeTracks: [],
    homeQuery: 'Top Hits 2025',
    queue: [],
    queueIndex: -1,
    currentTrack: null,
    currentFormatInfo: 'STREAM',
    isPlaying: false,
    repeatOne: false,
    abLoop: { a: null, b: null },
    playbackRate: 1.0,
    pitchMode: false,

    // Lyrics & Canvas
    lyricsData: null,
    lyricsSweepMode: (localStorage.getItem('vm_lyrics_sweep_mode') === 'side') ? 'side' : 'top',
    activeLineIndex: -1,
    canvasVideoUrl: null,
    hlsInstance: null,
    hlsBgInstance: null,
    audioHls: null,
    audioIsSameOrigin: true,

    // Web Audio EQ
    audioCtx: null,
    mediaSource: null,
    eqFilters: [],
    limiterNode: null,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const audioEl = $('audioPlayer');

  // State persistence debounce
  let syncTimer = null;
  let toastTimer = null;
  let rafLyricsId = null;

  function showToast(msg) {
    const banner = $('toastBanner');
    $('toastText').textContent = msg;
    banner.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      banner.classList.add('hidden');
    }, 5000);
  }

  $('toastBanner').addEventListener('click', () => {
    $('toastBanner').classList.add('hidden');
    if (toastTimer) clearTimeout(toastTimer);
  });

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${rem < 10 ? '0' : ''}${rem}`;
  }

  function trackKey(track) {
    if (!track) return '';
    return String(track.id || `${track.title || ''}__${track.artist || ''}`).trim();
  }

  function syncKey(track) {
    if (!track) return '';
    return `${(track.title || '').toLowerCase()}__${(track.artist || '').toLowerCase()}`;
  }

  function isFav(track) {
    const k = trackKey(track);
    return appState.favorites.some((t) => trackKey(t) === k);
  }

  function safeArt(track) {
    return (track && track.artworkUrl) ||
      'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" rx="20" fill="%231a1826"/><circle cx="60" cy="60" r="24" fill="%239d4edd" opacity="0.5"/></svg>';
  }

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  // --------------------------------------------------------------------------
  // State Save & Server Sync
  // --------------------------------------------------------------------------
  function saveLocalCache() {
    try {
      const payload = {
        theme: appState.theme,
        glass: appState.glass,
        canvasEnabled: appState.canvasEnabled,
        eqEnabled: appState.eqEnabled,
        eqPreset: appState.eqPreset,
        eqBands: appState.eqBands,
        favorites: appState.favorites,
        playlists: appState.playlists,
        taste: appState.taste,
        lyricSync: appState.lyricSync,
        playbackRate: appState.playbackRate,
        pitchMode: appState.pitchMode,
      };
      localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(payload));
    } catch (_) {}
  }

  function loadLocalCache() {
    try {
      const raw = localStorage.getItem(LOCAL_CACHE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  function applyServerState(st) {
    if (!st || typeof st !== 'object') return;
    if (st.theme === 'violet' || st.theme === 'blue') appState.theme = st.theme;
    if (st.glass && typeof st.glass === 'object') {
      appState.glass = {
        enabled: st.glass.enabled !== false,
        transparency: Math.min(0.85, Math.max(0.2, Number(st.glass.transparency ?? 0.45))),
        blurPx: Math.min(60, Math.max(4, Number(st.glass.blurPx ?? 28))),
      };
    }
    if (typeof st.canvasEnabled === 'boolean') appState.canvasEnabled = st.canvasEnabled;
    if (typeof st.eqEnabled === 'boolean') appState.eqEnabled = st.eqEnabled;
    if (typeof st.eqPreset === 'string') appState.eqPreset = st.eqPreset;
    if (Array.isArray(st.eqBands) && st.eqBands.length === 5) {
      appState.eqBands = st.eqBands.map((v) => Number(v) || 0);
    }
    if (Array.isArray(st.favorites)) appState.favorites = st.favorites;
    if (Array.isArray(st.playlists)) appState.playlists = st.playlists;
    if (st.taste && typeof st.taste === 'object') appState.taste = st.taste;
    if (st.lyricSync && typeof st.lyricSync === 'object') appState.lyricSync = st.lyricSync;
    if (typeof st.playbackRate === 'number' && Number.isFinite(st.playbackRate)) {
      appState.playbackRate = Math.max(0.5, Math.min(2.0, Math.round(st.playbackRate * 100) / 100));
    }
    if (typeof st.pitchMode === 'boolean') appState.pitchMode = st.pitchMode;
  }

  function scheduleServerSync() {
    saveLocalCache();
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      try {
        await fetch('/api/user/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            initData: appState.initData,
            theme: appState.theme,
            glass: appState.glass,
            canvasEnabled: appState.canvasEnabled,
            eqEnabled: appState.eqEnabled,
            eqPreset: appState.eqPreset,
            eqBands: appState.eqBands,
            favorites: appState.favorites,
            playlists: appState.playlists,
            taste: appState.taste,
            lyricSync: appState.lyricSync,
            playbackRate: appState.playbackRate,
            pitchMode: appState.pitchMode,
          }),
        });
      } catch (_) {}
    }, 450);
  }

  // --------------------------------------------------------------------------
  // Theme, Glass & Equalizer Application
  // --------------------------------------------------------------------------
  function applyThemeAndGlass() {
    document.body.classList.remove('theme-violet', 'theme-blue', 'glass-enabled');
    document.body.classList.add(appState.theme === 'blue' ? 'theme-blue' : 'theme-violet');
    if (appState.glass.enabled) document.body.classList.add('glass-enabled');

    document.documentElement.style.setProperty('--glass-alpha', String(appState.glass.transparency));
    document.documentElement.style.setProperty('--glass-blur', `${appState.glass.blurPx}px`);

    if (tg) {
      const hex = appState.theme === 'blue' ? '#050810' : '#0b0b10';
      try {
        if (tg.setHeaderColor) tg.setHeaderColor(hex);
        if (tg.setBackgroundColor) tg.setBackgroundColor(hex);
      } catch (_) {}
    }

    document.querySelectorAll('.theme-card').forEach((card) => {
      card.classList.toggle('active', card.dataset.theme === appState.theme);
    });

    $('glassEnabledToggle').checked = appState.glass.enabled;
    $('glassControlsGroup').style.opacity = appState.glass.enabled ? '1' : '0.45';
    $('glassControlsGroup').style.pointerEvents = appState.glass.enabled ? 'auto' : 'none';

    const pct = Math.round(appState.glass.transparency * 100);
    $('glassAlphaSlider').value = String(pct);
    $('glassAlphaVal').textContent = `${pct}%`;
    $('glassBlurSlider').value = String(Math.round(appState.glass.blurPx));
    $('glassBlurVal').textContent = `${Math.round(appState.glass.blurPx)} px`;

    document.querySelectorAll('#glassPresetChips .preset-chip').forEach((chip) => {
      const ca = Math.round(Number(chip.dataset.alpha) * 100);
      const cb = Math.round(Number(chip.dataset.blur));
      chip.classList.toggle('active', Math.abs(ca - pct) <= 2 && Math.abs(cb - appState.glass.blurPx) <= 2);
    });

    $('canvasEnabledToggle').checked = appState.canvasEnabled;
  }

  function applyEqUi() {
    $('eqEnabledToggle').checked = appState.eqEnabled;
    $('eqControlsGroup').style.opacity = appState.eqEnabled ? '1' : '0.45';
    $('eqControlsGroup').style.pointerEvents = appState.eqEnabled ? 'auto' : 'none';

    document.querySelectorAll('#eqPresetChips .preset-chip').forEach((chip) => {
      chip.classList.toggle('active', chip.dataset.preset === appState.eqPreset);
    });
    document.querySelectorAll('.eq-vslider').forEach((sl) => {
      const idx = Number(sl.dataset.band);
      const db = appState.eqBands[idx] || 0;
      sl.value = String(db);
      const lbl = document.querySelector(`[data-band-val="${idx}"]`);
      if (lbl) lbl.textContent = `${db > 0 ? '+' : ''}${db} dB`;
    });
    updateWebAudioEq();
  }

  function ensureWebAudioEq() {
    // Only attach MediaElementAudioSourceNode for same-origin streams (/api/audio)
    if (!appState.audioIsSameOrigin) return;
    if (appState.audioCtx) {
      if (appState.audioCtx.state === 'suspended') {
        appState.audioCtx.resume().catch(() => {});
      }
      return;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(audioEl);
      let prev = source;
      const filters = EQ_FREQS.map((freq, idx) => {
        const f = ctx.createBiquadFilter();
        f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
        f.frequency.value = freq;
        f.Q.value = 1.1;
        f.gain.value = appState.eqEnabled ? (appState.eqBands[idx] || 0) : 0;
        prev.connect(f);
        prev = f;
        return f;
      });
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 12;
      limiter.ratio.value = 6;
      limiter.attack.value = 0.004;
      limiter.release.value = 0.15;
      prev.connect(limiter);
      limiter.connect(ctx.destination);

      appState.audioCtx = ctx;
      appState.mediaSource = source;
      appState.eqFilters = filters;
      appState.limiterNode = limiter;
    } catch (_) {
      // Gracefully bypass if browser restricts Web Audio
    }
  }

  function updateWebAudioEq() {
    if (!appState.eqFilters.length) return;
    appState.eqFilters.forEach((f, idx) => {
      f.gain.value = appState.eqEnabled ? (appState.eqBands[idx] || 0) : 0;
    });
  }

  function applyPlaybackRate() {
    const rate = Math.max(0.5, Math.min(2.0, Math.round((Number(appState.playbackRate) || 1) * 100) / 100));
    appState.playbackRate = rate;
    const preserve = !appState.pitchMode;
    try {
      audioEl.defaultPlaybackRate = rate;
      audioEl.playbackRate = rate;
      if ('preservesPitch' in audioEl) audioEl.preservesPitch = preserve;
      if ('mozPreservesPitch' in audioEl) audioEl.mozPreservesPitch = preserve;
      if ('webkitPreservesPitch' in audioEl) audioEl.webkitPreservesPitch = preserve;
    } catch (_) {}

    const badge = $('speedToggleBtn');
    const strip = $('speedControlStrip');
    if (badge) {
      badge.textContent = `⚡ ${rate.toFixed(2)}×`;
      badge.classList.toggle('active', rate !== 1.0 || appState.pitchMode || (strip && !strip.classList.contains('hidden')));
    }
    document.querySelectorAll('.speed-chip[data-rate]').forEach((chip) => {
      chip.classList.toggle('active', Math.abs(Number(chip.dataset.rate) - rate) < 0.02);
    });
    const pitchBtn = $('pitchShiftBtn');
    if (pitchBtn) {
      pitchBtn.classList.toggle('active', appState.pitchMode);
      pitchBtn.textContent = appState.pitchMode ? 'Тон: Вкл' : 'Тон';
    }
  }

  // --------------------------------------------------------------------------
  // Telegram Auth & Profile
  // --------------------------------------------------------------------------
  function renderProfileCard() {
    const u = appState.user;
    if (!u) {
      $('tgUserBadge').textContent = 'Локальный режим (без Telegram)';
      $('tgProfileName').textContent = 'Гость';
      $('tgProfileHandle').textContent = 'Откройте Mini App через бота в Telegram для облачной синхронизации';
      $('tgVerifiedPill').classList.add('hidden');
      return;
    }
    const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || 'Пользователь';
    $('tgUserBadge').textContent = u.username ? `@${u.username}` : fullName;
    $('tgProfileName').textContent = fullName;
    $('tgProfileHandle').textContent = u.username ? `@${u.username} • ID ${u.id}` : `ID ${u.id}`;
    if (u.photoUrl) {
      $('tgAvatarImg').src = u.photoUrl;
      $('tgAvatarImg').classList.remove('hidden');
      $('tgAvatarFallback').classList.add('hidden');
    } else {
      $('tgAvatarFallback').textContent = (fullName[0] || 'V').toUpperCase();
    }
    $('tgVerifiedPill').classList.toggle('hidden', !appState.verified);
  }

  async function initTelegramSession() {
    const cached = loadLocalCache();
    if (cached) {
      applyServerState(cached);
      applyThemeAndGlass();
      applyEqUi();
      applyPlaybackRate();
    }

    try {
      const res = await fetch('/api/auth/telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: appState.initData }),
      });
      const data = await res.json();
      appState.verified = Boolean(data.verified);
      appState.user = data.user || null;
      if (data.state) applyServerState(data.state);
      applyThemeAndGlass();
      applyEqUi();
      applyPlaybackRate();
      renderProfileCard();
      renderFavorites();
      renderPlaylists();
    } catch (_) {
      renderProfileCard();
    }
  }

  // --------------------------------------------------------------------------
  // Navigation & Nested Touch Swipes (Main 3 tabs + Mediateka 2 subtabs + Player)
  // --------------------------------------------------------------------------
  function switchMainTab(idx) {
    const clamped = Math.max(0, Math.min(2, Number(idx) || 0));
    appState.activeTab = clamped;
    $('mainPagerTrack').style.transform = `translate3d(-${clamped * 33.333333}%, 0, 0)`;
    $('mainNavPill').style.transform = `translate3d(${clamped * 100}%, 0, 0)`;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.tab) === clamped);
    });
  }

  function switchLibSubtab(idx) {
    const clamped = Math.max(0, Math.min(1, Number(idx) || 0));
    appState.activeLibSubtab = clamped;
    $('librarySubpagerTrack').style.transform = `translate3d(-${clamped * 50}%, 0, 0)`;
    $('librarySubtabPill').style.transform = `translate3d(${clamped * 100}%, 0, 0)`;
    document.querySelectorAll('.subtab-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.subtab) === clamped);
    });
  }

  function switchPlayerPage(idx) {
    const clamped = Math.max(0, Math.min(1, Number(idx) || 0));
    appState.activePlayerPage = clamped;
    $('playerPagerTrack').style.transform = `translate3d(-${clamped * 50}%, 0, 0)`;
    $('playerModePill').style.transform = `translate3d(${clamped * 100}%, 0, 0)`;
    document.querySelectorAll('.player-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.ppage) === clamped);
    });
    updateLyricsVideoBackdrop();
    updateLyricsRafLoop();
  }

  function updateLyricsVideoBackdrop() {
    const active = Boolean(appState.canvasEnabled && appState.canvasVideoUrl && appState.activePlayerPage === 1);
    const bgVid = $('canvasLyricsBgVideo');
    $('fullPlayer').classList.toggle('lyrics-canvas-active', active);
    if (!bgVid) return;
    if (active) {
      bgVid.classList.remove('hidden');
      bgVid.play().catch(() => {});
    }
  }

  function attachHorizontalSwipe({ viewport, track, pageCount, getIndex, onSwitch, shouldIgnore }) {
    let startX = 0;
    let startY = 0;
    let tracking = false;
    let lockedAxis = null;
    let deltaX = 0;
    const widthPctPerPage = 100 / pageCount;

    viewport.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      if (shouldIgnore && shouldIgnore(e)) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      deltaX = 0;
      tracking = true;
      lockedAxis = null;
    }, { passive: true });

    viewport.addEventListener('touchmove', (e) => {
      if (!tracking) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!lockedAxis) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        lockedAxis = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'x' : 'y';
        if (lockedAxis === 'x') {
          track.style.transition = 'none';
        } else {
          tracking = false;
          return;
        }
      }
      if (lockedAxis === 'x') {
        deltaX = dx;
        const idx = getIndex();
        const atEdge = (idx === 0 && dx > 0) || (idx === pageCount - 1 && dx < 0);
        const effDx = atEdge ? dx * 0.28 : dx;
        const vw = viewport.clientWidth || 360;
        const shiftPct = (effDx / vw) * widthPctPerPage;
        track.style.transform = `translate3d(${-idx * widthPctPerPage + shiftPct}%, 0, 0)`;
      }
    }, { passive: true });

    const finish = () => {
      if (!tracking || lockedAxis !== 'x') {
        tracking = false;
        return;
      }
      tracking = false;
      track.style.transition = '';
      const idx = getIndex();
      const threshold = Math.min(72, (viewport.clientWidth || 360) * 0.22);
      let next = idx;
      if (deltaX < -threshold && idx < pageCount - 1) next = idx + 1;
      else if (deltaX > threshold && idx > 0) next = idx - 1;
      onSwitch(next);
    };

    viewport.addEventListener('touchend', finish, { passive: true });
    viewport.addEventListener('touchcancel', finish, { passive: true });
  }

  // Stop parent pager swipe while scrolling horizontal featured row or range sliders
  $('featuredRow').addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  $('genreChips').addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  $('seekSlider').addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });

  // Library subpager handles swipes on subtabs first; stops propagation to main pager when inside subtab movement
  attachHorizontalSwipe({
    viewport: $('librarySubpagerViewport'),
    track: $('librarySubpagerTrack'),
    pageCount: 2,
    getIndex: () => appState.activeLibSubtab,
    onSwitch: (i) => switchLibSubtab(i),
  });

  attachHorizontalSwipe({
    viewport: $('mainPagerViewport'),
    track: $('mainPagerTrack'),
    pageCount: 3,
    getIndex: () => appState.activeTab,
    shouldIgnore: (e) => {
      const target = e.target;
      if (!target) return false;
      if (target.closest('#librarySubpagerViewport') && appState.activeTab === 1 && appState.activeLibSubtab === 0) {
        // Let subpager handle right-swipe -> Избранное; left-swipe from Избранное -> Плейлисты
        return false;
      }
      return Boolean(target.closest('input[type="range"], #featuredRow, #genreChips'));
    },
    onSwitch: (i) => switchMainTab(i),
  });

  // Prevent double-handling between mainPager and librarySubpager when swiping horizontally inside library
  $('librarySubpagerViewport').addEventListener('touchmove', (e) => {
    // Allow left-edge swipe back to Home only if already on Playlists (subtab 0)
    // Otherwise let subpager consume the gesture smoothly
    if (appState.activeLibSubtab === 1) {
      e.stopPropagation();
    }
  }, { passive: true });

  attachHorizontalSwipe({
    viewport: $('playerPagerViewport'),
    track: $('playerPagerTrack'),
    pageCount: 2,
    getIndex: () => appState.activePlayerPage,
    onSwitch: (i) => switchPlayerPage(i),
  });

  // Full Player Drag-Down Dismissal
  (function setupPlayerDismissDrag() {
    const fp = $('fullPlayer');
    const zone = $('playerDragZone');
    let startY = 0;
    let dragging = false;
    let dy = 0;

    zone.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      if (e.target.closest('button')) return;
      startY = e.touches[0].clientY;
      dy = 0;
      dragging = true;
      fp.style.transition = 'none';
    }, { passive: true });

    zone.addEventListener('touchmove', (e) => {
      if (!dragging) return;
      dy = Math.max(0, e.touches[0].clientY - startY);
      fp.style.transform = `translate3d(0, ${dy}px, 0)`;
    }, { passive: true });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      fp.style.transition = '';
      if (dy > 95) {
        closeFullPlayer();
      } else {
        fp.style.transform = '';
      }
    };
    zone.addEventListener('touchend', endDrag, { passive: true });
    zone.addEventListener('touchcancel', endDrag, { passive: true });
  })();

  function openFullPlayer() {
    if (!appState.currentTrack) return;
    const fp = $('fullPlayer');
    fp.classList.remove('hidden');
    fp.style.transform = '';
    requestAnimationFrame(() => fp.classList.add('open'));
    fp.setAttribute('aria-hidden', 'false');
    updateLyricsRafLoop();
  }

  function closeFullPlayer() {
    const fp = $('fullPlayer');
    fp.style.transform = '';
    fp.classList.remove('open');
    fp.setAttribute('aria-hidden', 'true');
    updateLyricsRafLoop();
    setTimeout(() => {
      if (!fp.classList.contains('open')) fp.classList.add('hidden');
    }, 330);
  }

  // --------------------------------------------------------------------------
  // Taste Profile & Recommendations ("Умная волна")
  // --------------------------------------------------------------------------
  function recordTaste(track, weight) {
    if (!track) return;
    if (!appState.taste || typeof appState.taste !== 'object') {
      appState.taste = { artists: {}, genres: {}, tokens: {}, skipped: [] };
    }
    const t = appState.taste;
    t.artists = t.artists || {};
    t.genres = t.genres || {};
    t.tokens = t.tokens || {};
    t.skipped = Array.isArray(t.skipped) ? t.skipped : [];

    const mainArtist = String(track.artist || '').split(/,|feat\.|ft\.|&|x /i)[0].trim().toLowerCase();
    if (mainArtist) t.artists[mainArtist] = (t.artists[mainArtist] || 0) + weight;

    const genre = String(track.genre || '').trim().toLowerCase();
    if (genre && genre !== 'unknown') t.genres[genre] = (t.genres[genre] || 0) + weight;

    String(track.title || '')
      .toLowerCase()
      .split(/[^a-zа-яё0-9]+/i)
      .filter((w) => w.length >= 3)
      .slice(0, 5)
      .forEach((tok) => {
        t.tokens[tok] = (t.tokens[tok] || 0) + weight * 0.5;
      });

    if (weight < 0 && track.id) {
      if (!t.skipped.includes(track.id)) t.skipped.push(track.id);
      if (t.skipped.length > 60) t.skipped = t.skipped.slice(-60);
    }
    scheduleServerSync();
  }

  async function loadRecommendations(showFeedback = false) {
    $('waveReasonText').textContent = 'Обновляем умную волну...';
    try {
      const res = await fetch('/api/recommendations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: appState.initData }),
      });
      const data = await res.json();
      appState.waveTracks = Array.isArray(data.tracks) ? data.tracks : [];
      appState.featuredTracks = appState.waveTracks.slice(0, 24);
      const waveBadge = $('waveCountBadge');
      if (waveBadge) {
        waveBadge.textContent = `${appState.waveTracks.length} треков`;
        waveBadge.classList.toggle('hidden', appState.waveTracks.length === 0);
      }
      $('waveReasonText').textContent = data.reasonText || 'Подборка по вашим вкусам';
      renderFeaturedRow();
      if (showFeedback) showToast(`Умная волна обновлена: ${appState.waveTracks.length} треков`);
    } catch (_) {
      $('waveReasonText').textContent = 'Не удалось загрузить волну, проверьте сеть';
    }
  }

  async function searchTracks(query) {
    const q = (query || '').trim();
    if (!q) return;
    appState.homeQuery = q;
    $('resultsTitle').textContent = `Поиск: ${q}`;
    $('homeTrackList').innerHTML = '<div class="empty-state">Ищем треки...</div>';
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      appState.homeTracks = Array.isArray(data.tracks) ? data.tracks : [];
      renderHomeTracks();
    } catch (_) {
      $('homeTrackList').innerHTML = '<div class="empty-state">Ошибка поиска. Попробуйте ещё раз.</div>';
    }
  }

  // --------------------------------------------------------------------------
  // Rendering: Featured, Home, Favorites, Playlists, PlaylistDetail
  // --------------------------------------------------------------------------
  function renderFeaturedRow() {
    const row = $('featuredRow');
    const list = appState.featuredTracks;
    $('featuredCountLabel').textContent = `${list.length} треков`;
    if (!list.length) {
      row.innerHTML = '';
      $('featuredSectionHeader').classList.add('hidden');
      return;
    }
    $('featuredSectionHeader').classList.remove('hidden');
    const activeKey = trackKey(appState.currentTrack);
    row.innerHTML = '';
    list.forEach((track, idx) => {
      const card = document.createElement('div');
      card.className = 'featured-card' + (trackKey(track) === activeKey ? ' active' : '');
      card.innerHTML = `
        <div class="featured-art-wrap">
          <img src="${safeArt(track)}" alt="" loading="lazy" />
          <div class="featured-play-chip">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><polygon points="7 4 20 12 7 20 7 4"></polygon></svg>
          </div>
        </div>
        <div class="featured-title">${escapeHtml(track.title)}</div>
        <div class="featured-artist">${escapeHtml(track.artist)}</div>
      `;
      card.addEventListener('click', () => playFromQueue(list, idx));
      row.appendChild(card);
    });
  }

  function createTrackRowElement(track, list, idx, options = {}) {
    const row = document.createElement('div');
    const isCurrent = trackKey(track) === trackKey(appState.currentTrack);
    row.className = 'track-item' + (isCurrent ? ' active' : '');
    const favActive = isFav(track);
    const dur = track.durationMs ? formatTime(track.durationMs / 1000) : '';
    const subText = [track.artist, dur].filter(Boolean).join(' • ');

    row.innerHTML = `
      <div class="track-art-wrap">
        <img class="track-art" src="${safeArt(track)}" alt="" loading="lazy" />
        ${isCurrent && appState.isPlaying ? '<div class="track-eq-overlay"><span></span><span></span><span></span></div>' : ''}
      </div>
      <div class="track-meta">
        <div class="track-title">${escapeHtml(track.title)}</div>
        <div class="track-sub">${escapeHtml(subText)}</div>
      </div>
      <div class="track-actions">
        ${options.removeFromPlaylist ? '<button class="track-mini-btn btn-remove-pl" title="Убрать из плейлиста">✕</button>' : '<button class="track-mini-btn btn-add-pl" title="В плейлист">+</button>'}
        <button class="track-mini-btn btn-dl" title="Скачать MP3">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
          </svg>
        </button>
        <button class="fav-btn ${favActive ? 'is-fav' : ''}" aria-label="В избранное">
          <span class="fav-burst"></span>
          <svg viewBox="0 0 24 24" class="heart-svg"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
        </button>
      </div>
    `;

    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      playFromQueue(list, idx);
    });

    const favBtn = row.querySelector('.fav-btn');
    favBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFavorite(track, favBtn);
    });

    const dlBtn = row.querySelector('.btn-dl');
    dlBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      downloadTrack(track);
    });

    const addBtn = row.querySelector('.btn-add-pl');
    if (addBtn) {
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openAddToPlaylistModal(track);
      });
    }

    const remBtn = row.querySelector('.btn-remove-pl');
    if (remBtn && options.onRemove) {
      remBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        options.onRemove(idx);
      });
    }

    return row;
  }

  function renderHomeTracks() {
    const box = $('homeTrackList');
    const list = appState.homeTracks;
    $('resultsCount').textContent = `${list.length} треков`;
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">Ничего не найдено. Попробуйте другой запрос.</div>';
      return;
    }
    box.innerHTML = '';
    list.forEach((tr, i) => box.appendChild(createTrackRowElement(tr, list, i)));
  }

  function renderFavorites() {
    const box = $('favoritesTrackList');
    const list = appState.favorites;
    $('favBadgeCount').textContent = String(list.length);
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">Избранных треков пока нет.<br/>Нажмите ❤️ на любом треке, чтобы сохранить его.</div>';
      return;
    }
    box.innerHTML = '';
    list.forEach((tr, i) => box.appendChild(createTrackRowElement(tr, list, i)));
  }

  function renderPlaylists() {
    const grid = $('playlistsGrid');
    const pls = appState.playlists;
    if (!pls.length) {
      grid.innerHTML = '<div class="empty-state">Плейлистов пока нет.<br/>Создайте новый или импортируйте из Spotify / SoundCloud!</div>';
    } else {
      grid.innerHTML = '';
      pls.forEach((pl) => {
        const card = document.createElement('div');
        card.className = 'playlist-card';
        const firstArt = pl.tracks && pl.tracks[0] && pl.tracks[0].artworkUrl;
        card.innerHTML = `
          <div class="playlist-thumb">${firstArt ? `<img src="${firstArt}" alt="" />` : '🎵'}</div>
          <div class="playlist-info">
            <strong>${escapeHtml(pl.name)}</strong>
            <span>${pl.tracks ? pl.tracks.length : 0} треков</span>
          </div>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"></polyline></svg>
        `;
        card.addEventListener('click', () => openPlaylistDetail(pl.id));
        grid.appendChild(card);
      });
    }

    if (appState.activePlaylistId) {
      renderPlaylistDetail();
    }
  }

  function openPlaylistDetail(id) {
    appState.activePlaylistId = id;
    $('playlistsOverview').classList.add('hidden');
    $('playlistDetailView').classList.remove('hidden');
    renderPlaylistDetail();
  }

  function closePlaylistDetail() {
    appState.activePlaylistId = null;
    $('playlistDetailView').classList.add('hidden');
    $('playlistsOverview').classList.remove('hidden');
  }

  function renderPlaylistDetail() {
    const pl = appState.playlists.find((p) => p.id === appState.activePlaylistId);
    if (!pl) {
      closePlaylistDetail();
      return;
    }
    const tracks = Array.isArray(pl.tracks) ? pl.tracks : [];
    $('detailTitle').textContent = pl.name;
    $('detailMeta').textContent = `${tracks.length} треков`;
    const firstArt = tracks[0] && tracks[0].artworkUrl;
    $('detailCoverBox').innerHTML = firstArt ? `<img src="${firstArt}" alt="" />` : '🎵';

    const listBox = $('detailTrackList');
    if (!tracks.length) {
      listBox.innerHTML = '<div class="empty-state">В этом плейлисте пока пусто. Добавьте треки через кнопку «+»!</div>';
      return;
    }
    listBox.innerHTML = '';
    tracks.forEach((tr, i) => {
      listBox.appendChild(
        createTrackRowElement(tr, tracks, i, {
          removeFromPlaylist: true,
          onRemove: (removeIdx) => {
            pl.tracks.splice(removeIdx, 1);
            scheduleServerSync();
            renderPlaylists();
            showToast('Трек удалён из плейлиста');
          },
        }),
      );
    });
  }

  function refreshAllTrackLists() {
    renderFeaturedRow();
    renderHomeTracks();
    renderFavorites();
    renderPlaylists();
  }

  // --------------------------------------------------------------------------
  // Favorite Toggle + Smart Shuffle + Download
  // --------------------------------------------------------------------------
  function triggerHeartAnim(btn) {
    if (!btn) return;
    btn.classList.remove('animate-pop');
    void btn.offsetWidth;
    btn.classList.add('animate-pop');
  }

  function toggleFavorite(track, btnEl) {
    if (!track) return;
    const k = trackKey(track);
    const idx = appState.favorites.findIndex((t) => trackKey(t) === k);
    let added = false;
    if (idx >= 0) {
      appState.favorites.splice(idx, 1);
    } else {
      appState.favorites.unshift(track);
      added = true;
      recordTaste(track, 3.0);
    }
    scheduleServerSync();
    if (added && btnEl) triggerHeartAnim(btnEl);

    if (appState.currentTrack && trackKey(appState.currentTrack) === k) {
      const nowFav = isFav(appState.currentTrack);
      $('miniFavBtn').classList.toggle('is-fav', nowFav);
      $('fullFavBtn').classList.toggle('is-fav', nowFav);
      if (added) {
        triggerHeartAnim($('miniFavBtn'));
        triggerHeartAnim($('fullFavBtn'));
      }
    }
    refreshAllTrackLists();
  }

  function smartShuffleList(sourceList) {
    if (!sourceList || !sourceList.length) return [];
    const curKey = trackKey(appState.currentTrack);
    // Group by primary artist to avoid back-to-back repeats (exact Android VibeMusic logic)
    const buckets = new Map();
    sourceList.forEach((tr) => {
      const art = String(tr.artist || 'unknown').split(/,|feat\.|ft\./i)[0].trim().toLowerCase();
      if (!buckets.has(art)) buckets.set(art, []);
      buckets.get(art).push(tr);
    });
    for (const arr of buckets.values()) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
    }
    const keys = [...buckets.keys()];
    for (let i = keys.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [keys[i], keys[j]] = [keys[j], keys[i]];
    }
    const result = [];
    let hasMore = true;
    while (hasMore) {
      hasMore = false;
      for (const k of keys) {
        const arr = buckets.get(k);
        if (arr && arr.length) {
          result.push(arr.pop());
          hasMore = true;
        }
      }
    }
    if (result.length > 1 && trackKey(result[0]) === curKey) {
      const [first] = result.splice(0, 1);
      result.push(first);
    }
    return result;
  }

  function downloadTrack(track) {
    if (!track) return;
    const url = `/api/audio?id=${encodeURIComponent(track.id || '')}&title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&download=1`;
    const a = document.createElement('a');
    a.href = url;
    a.download = `${track.artist || 'Track'} - ${track.title || 'Audio'}.mp3`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast(`Скачивание: ${track.title}`);
  }

  // --------------------------------------------------------------------------
  // Modals: Create / Rename Playlist, Spotify/SC Import, Add to Playlist
  // --------------------------------------------------------------------------
  let playlistModalMode = 'create';
  let pendingTrackToAdd = null;

  function openModal(cardId) {
    $('modalBackdrop').classList.remove('hidden');
    ['modalPlaylistPrompt', 'modalImport', 'modalAddToPlaylist'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== cardId);
    });
  }

  function closeModal() {
    $('modalBackdrop').classList.add('hidden');
  }

  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });

  function openCreatePlaylistModal() {
    playlistModalMode = 'create';
    $('modalPlaylistTitle').textContent = 'Новый плейлист';
    $('modalPlaylistInput').value = '';
    openModal('modalPlaylistPrompt');
    setTimeout(() => $('modalPlaylistInput').focus(), 40);
  }

  function openRenamePlaylistModal() {
    const pl = appState.playlists.find((p) => p.id === appState.activePlaylistId);
    if (!pl) return;
    playlistModalMode = 'rename';
    $('modalPlaylistTitle').textContent = 'Переименовать плейлист';
    $('modalPlaylistInput').value = pl.name;
    openModal('modalPlaylistPrompt');
    setTimeout(() => $('modalPlaylistInput').focus(), 40);
  }

  $('modalPlaylistCancel').addEventListener('click', closeModal);
  $('modalPlaylistConfirm').addEventListener('click', () => {
    const name = $('modalPlaylistInput').value.trim();
    if (!name) return;
    if (playlistModalMode === 'create') {
      const id = `pl_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const newPl = { id, name, tracks: [] };
      if (pendingTrackToAdd) {
        newPl.tracks.push(pendingTrackToAdd);
        pendingTrackToAdd = null;
        showToast(`Создан «${name}» и добавлен трек`);
      } else {
        showToast(`Плейлист «${name}» создан`);
      }
      appState.playlists.unshift(newPl);
    } else {
      const pl = appState.playlists.find((p) => p.id === appState.activePlaylistId);
      if (pl) {
        pl.name = name;
        showToast(`Переименовано в «${name}»`);
      }
    }
    scheduleServerSync();
    renderPlaylists();
    closeModal();
  });

  function openAddToPlaylistModal(track) {
    if (!track) return;
    pendingTrackToAdd = track;
    $('addToPlaylistTrackLabel').textContent = `${track.artist} — ${track.title}`;
    const listBox = $('addToPlaylistList');
    if (!appState.playlists.length) {
      listBox.innerHTML = '<div class="empty-state" style="padding:14px">Нет плейлистов. Нажмите «+ Новый».</div>';
    } else {
      listBox.innerHTML = '';
      appState.playlists.forEach((pl) => {
        const btn = document.createElement('button');
        btn.className = 'modal-choice-item';
        const already = (pl.tracks || []).some((t) => trackKey(t) === trackKey(track));
        btn.innerHTML = `<strong>${escapeHtml(pl.name)}</strong><span>${already ? 'Уже в списке' : `${(pl.tracks || []).length} треков`}</span>`;
        btn.addEventListener('click', () => {
          pl.tracks = pl.tracks || [];
          if (!already) {
            pl.tracks.push(track);
            scheduleServerSync();
            renderPlaylists();
            showToast(`Добавлено в «${pl.name}»`);
          } else {
            showToast(`Уже в «${pl.name}»`);
          }
          pendingTrackToAdd = null;
          closeModal();
        });
        listBox.appendChild(btn);
      });
    }
    openModal('modalAddToPlaylist');
  }

  $('modalAddCancel').addEventListener('click', () => {
    pendingTrackToAdd = null;
    closeModal();
  });
  $('modalAddNewPlaylistQuick').addEventListener('click', () => {
    openCreatePlaylistModal();
  });

  $('importBtn').addEventListener('click', () => {
    $('modalImportInput').value = '';
    openModal('modalImport');
  });
  $('modalImportCancel').addEventListener('click', closeModal);
  $('modalImportSubmit').addEventListener('click', async () => {
    const raw = $('modalImportInput').value.trim();
    if (!raw) return;
    const btn = $('modalImportSubmit');
    btn.disabled = true;
    btn.textContent = 'Импорт...';
    try {
      const res = await fetch('/api/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: raw }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Ошибка импорта');
      const newPl = {
        id: `pl_${Date.now()}`,
        name: data.name || 'Импорт',
        tracks: Array.isArray(data.tracks) ? data.tracks : [],
      };
      appState.playlists.unshift(newPl);
      scheduleServerSync();
      switchLibSubtab(0);
      renderPlaylists();
      openPlaylistDetail(newPl.id);
      closeModal();
      showToast(`Импортировано ${newPl.tracks.length} треков в «${newPl.name}»`);
    } catch (err) {
      showToast(err.message || 'Не удалось импортировать');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Импортировать';
    }
  });

  // --------------------------------------------------------------------------
  // Audio Playback, Canvas Video, A-B Loop & Repeat-1
  // --------------------------------------------------------------------------
  function updatePlayPauseButtons() {
    const playing = appState.isPlaying;
    document.querySelectorAll('.icon-play').forEach((el) => el.classList.toggle('hidden', playing));
    document.querySelectorAll('.icon-pause').forEach((el) => el.classList.toggle('hidden', !playing));
    $('lyricsEqBars').classList.toggle('playing', playing);
    refreshAllTrackLists();
  }

  function updateAbLoopUi() {
    const { a, b } = appState.abLoop;
    const btn = $('abLoopBtn');
    const lbl = $('abBtnLabel');
    const badge = $('abLoopBadge');
    const hl = $('abRangeHighlight');
    const dur = audioEl.duration;

    if (a === null) {
      btn.classList.remove('active');
      lbl.textContent = 'A-B';
      badge.classList.add('hidden');
      hl.classList.add('hidden');
    } else if (b === null) {
      btn.classList.add('active');
      lbl.textContent = 'A..';
      badge.textContent = `A: ${formatTime(a)}`;
      badge.classList.remove('hidden');
      hl.classList.add('hidden');
    } else {
      btn.classList.add('active');
      lbl.textContent = 'A-B';
      badge.textContent = `${formatTime(a)} – ${formatTime(b)}`;
      badge.classList.remove('hidden');
      if (Number.isFinite(dur) && dur > 0) {
        const leftPct = Math.max(0, Math.min(100, (a / dur) * 100));
        const widthPct = Math.max(1, Math.min(100 - leftPct, ((b - a) / dur) * 100));
        hl.style.left = `${leftPct}%`;
        hl.style.width = `${widthPct}%`;
        hl.classList.remove('hidden');
      }
    }
  }

  async function playFromQueue(list, index, openPlayer = false) {
    if (!Array.isArray(list) || !list.length) return;
    const safeIdx = ((index % list.length) + list.length) % list.length;

    // Record skip penalty if user manually skipped early (< 12s)
    if (appState.currentTrack && audioEl.currentTime > 1 && audioEl.currentTime < 12) {
      recordTaste(appState.currentTrack, -1.5);
    }

    appState.queue = list.slice();
    appState.queueIndex = safeIdx;
    const track = appState.queue[safeIdx];
    appState.currentTrack = track;
    appState.abLoop = { a: null, b: null };
    updateAbLoopUi();

    const art = safeArt(track);
    $('miniPlayer').classList.remove('hidden');
    $('miniArt').src = art;
    $('miniTitle').textContent = track.title || '—';
    $('miniArtist').textContent = track.artist || '—';
    $('miniFavBtn').classList.toggle('is-fav', isFav(track));

    $('fullArtwork').src = art;
    $('miniVideoThumb').src = art;
    $('playerBgBlur').style.backgroundImage = `url("${art}")`;
    $('fullTitle').textContent = track.title || '—';
    $('fullArtist').textContent = track.artist || '—';
    $('fullFavBtn').classList.toggle('is-fav', isFav(track));
    $('fullFormatBadge').textContent = track.formatInfo || 'ПОИСК ПОТОКА...';

    $('lyricsHeaderArt').src = art;
    $('lyricsHeaderTitle').textContent = track.title || '—';
    $('lyricsHeaderArtist').textContent = track.artist || '—';

    // Reset video canvas
    appState.canvasVideoUrl = null;
    $('fullPlayer').classList.remove('lyrics-canvas-active');
    if (appState.hlsInstance) {
      appState.hlsInstance.destroy();
      appState.hlsInstance = null;
    }
    if (appState.hlsBgInstance) {
      appState.hlsBgInstance.destroy();
      appState.hlsBgInstance = null;
    }
    const vid = $('canvasVideo');
    vid.pause();
    vid.removeAttribute('src');
    vid.classList.add('hidden');
    const bgVid = $('canvasLyricsBgVideo');
    if (bgVid) {
      bgVid.pause();
      bgVid.removeAttribute('src');
      bgVid.classList.add('hidden');
    }
    $('canvasBadge').classList.add('hidden');
    $('miniVideoThumb').classList.add('hidden');
    $('fullArtwork').classList.remove('hidden');

    if (openPlayer) openFullPlayer();
    refreshAllTrackLists();

    // Update MediaSession metadata for Telegram / OS background controls
    if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: track.title || '',
          artist: track.artist || '',
          artwork: track.artworkUrl ? [{ src: track.artworkUrl, sizes: '512x512', type: 'image/jpeg' }] : [],
        });
      } catch (_) {}
    }

    // Parallel: resolve audio, load lyrics, load canvas
    loadLyricsForTrack(track);
    if (appState.canvasEnabled) loadCanvasForTrack(track);

    try {
      const q = `id=${encodeURIComponent(track.id || '')}&title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`;
      const res = await fetch(`/api/resolve?${q}`);
      const info = await res.json();
      if (trackKey(appState.currentTrack) !== trackKey(track)) return;
      if (!res.ok || !info.streamUrl) throw new Error(info.error || 'Поток не найден');

      appState.currentFormatInfo = info.formatInfo || 'STREAM';
      $('fullFormatBadge').textContent = appState.currentFormatInfo;
      appState.audioIsSameOrigin = !info.isHls;

      if (appState.audioHls) {
        try { appState.audioHls.destroy(); } catch (_) {}
        appState.audioHls = null;
      }
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();

      if (info.isHls && window.Hls && window.Hls.isSupported()) {
        const audioHls = new window.Hls({ enableWorker: true, maxBufferLength: 60, backBufferLength: 60 });
        appState.audioHls = audioHls;
        audioHls.loadSource(info.streamUrl);
        audioHls.attachMedia(audioEl);
      } else {
        audioEl.src = info.streamUrl;
      }

      ensureWebAudioEq();
      applyPlaybackRate();
      await audioEl.play();
      applyPlaybackRate();
      appState.isPlaying = true;
      updatePlayPauseButtons();
      recordTaste(track, 2.0);
    } catch (err) {
      appState.isPlaying = false;
      updatePlayPauseButtons();
      showToast(`Ошибка воспроизведения: ${err.message || 'нет потока'}`);
    }
  }

  function playNext(autoEnded = false) {
    if (!appState.queue.length) return;
    if (autoEnded && appState.currentTrack) {
      recordTaste(appState.currentTrack, 2.5);
    }
    if (autoEnded && appState.repeatOne) {
      audioEl.currentTime = 0;
      audioEl.play().catch(() => {});
      return;
    }
    playFromQueue(appState.queue, appState.queueIndex + 1);
  }

  function playPrev() {
    if (!appState.queue.length) return;
    if (audioEl.currentTime > 3) {
      audioEl.currentTime = 0;
      return;
    }
    playFromQueue(appState.queue, appState.queueIndex - 1);
  }

  function togglePlayPause() {
    if (!appState.currentTrack) return;
    if (audioEl.paused) {
      ensureWebAudioEq();
      audioEl.play().catch(() => {});
    } else {
      audioEl.pause();
    }
  }

  audioEl.addEventListener('play', () => {
    appState.isPlaying = true;
    applyPlaybackRate();
    updatePlayPauseButtons();
    updateLyricsRafLoop();
  });
  audioEl.addEventListener('pause', () => {
    appState.isPlaying = false;
    updatePlayPauseButtons();
    updateLyricsRafLoop();
  });
  audioEl.addEventListener('ended', () => playNext(true));

  let isSeeking = false;
  let seekLockTargetSec = -1;
  let seekLockUntilMs = 0;
  let pendingSeekOnReadySec = -1;

  audioEl.addEventListener('loadedmetadata', () => {
    applyPlaybackRate();
    if (pendingSeekOnReadySec >= 0) {
      const t = pendingSeekOnReadySec;
      pendingSeekOnReadySec = -1;
      try { audioEl.currentTime = t; } catch (_) {}
    }
  });

  function getEffectiveDurationSec() {
    const metaSec = appState.currentTrack && appState.currentTrack.durationMs > 5000
      ? appState.currentTrack.durationMs / 1000
      : 0;
    const elDur = audioEl.duration;
    if (metaSec > 15) {
      if (Number.isFinite(elDur) && elDur > 5) {
        if (Math.abs(elDur - metaSec) <= 5) return elDur;
        if (audioEl.currentTime > metaSec + 1.5 && elDur > metaSec) return elDur;
      }
      return metaSec;
    }
    if (Number.isFinite(elDur) && elDur > 5) return elDur;
    return metaSec;
  }

  audioEl.addEventListener('seeked', () => {
    seekLockTargetSec = -1;
    seekLockUntilMs = 0;
    syncLyricsFrame();
  });

  audioEl.addEventListener('timeupdate', () => {
    const dur = getEffectiveDurationSec();
    const rawCur = audioEl.currentTime;
    const nowPerf = performance.now();
    const holdingSeek = seekLockTargetSec >= 0 && nowPerf < seekLockUntilMs && Math.abs(rawCur - seekLockTargetSec) > 1.5;
    if (!holdingSeek && seekLockTargetSec >= 0 && Math.abs(rawCur - seekLockTargetSec) <= 1.5) {
      seekLockTargetSec = -1;
    }
    const cur = holdingSeek ? seekLockTargetSec : rawCur;

    // Enforce A-B Loop
    if (appState.abLoop.a !== null && appState.abLoop.b !== null && rawCur >= appState.abLoop.b) {
      audioEl.currentTime = appState.abLoop.a;
      return;
    }

    if (Number.isFinite(dur) && dur > 0) {
      if (!isSeeking) {
        $('seekSlider').value = String(Math.round(Math.min(1000, (cur / dur) * 1000)));
      }
      $('miniProgressFill').style.width = `${Math.min(100, (cur / dur) * 100)}%`;
      $('timeElapsed').textContent = formatTime(cur);
      $('timeRemaining').textContent = `-${formatTime(Math.max(0, dur - cur))}`;
    } else {
      $('timeElapsed').textContent = formatTime(cur);
      $('timeRemaining').textContent = '-0:00';
    }
  });

  function commitSliderSeek() {
    const dur = getEffectiveDurationSec();
    if (Number.isFinite(dur) && dur > 0) {
      const target = Math.max(0, Math.min(dur - 0.35, ($('seekSlider').value / 1000) * dur));
      seekLockTargetSec = target;
      seekLockUntilMs = performance.now() + 2200;
      if (audioEl.readyState >= 1) {
        try { audioEl.currentTime = target; } catch (_) {}
      } else {
        pendingSeekOnReadySec = target;
      }
      $('timeElapsed').textContent = formatTime(target);
      $('timeRemaining').textContent = `-${formatTime(Math.max(0, dur - target))}`;
    }
    isSeeking = false;
    syncLyricsFrame();
  }

  $('seekSlider').addEventListener('input', () => {
    isSeeking = true;
    const dur = getEffectiveDurationSec();
    if (Number.isFinite(dur) && dur > 0) {
      const target = ($('seekSlider').value / 1000) * dur;
      $('timeElapsed').textContent = formatTime(target);
      $('timeRemaining').textContent = `-${formatTime(Math.max(0, dur - target))}`;
    }
  });
  $('seekSlider').addEventListener('change', commitSliderSeek);
  $('seekSlider').addEventListener('touchend', () => { if (isSeeking) commitSliderSeek(); }, { passive: true });
  $('seekSlider').addEventListener('pointerup', () => { if (isSeeking) commitSliderSeek(); });

  async function loadCanvasForTrack(track) {
    try {
      const res = await fetch(`/api/canvas?title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`);
      const data = await res.json();
      if (trackKey(appState.currentTrack) !== trackKey(track)) return;
      if (!appState.canvasEnabled || !data.videoUrl) return;

      const vid = $('canvasVideo');
      const bgVid = $('canvasLyricsBgVideo');
      appState.canvasVideoUrl = data.videoUrl;
      if (window.Hls && window.Hls.isSupported() && data.videoUrl.includes('.m3u8')) {
        appState.hlsInstance = new window.Hls({ enableWorker: true });
        appState.hlsInstance.loadSource(data.videoUrl);
        appState.hlsInstance.attachMedia(vid);
        appState.hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => vid.play().catch(() => {}));
        if (bgVid) {
          appState.hlsBgInstance = new window.Hls({ enableWorker: true });
          appState.hlsBgInstance.loadSource(data.videoUrl);
          appState.hlsBgInstance.attachMedia(bgVid);
          appState.hlsBgInstance.on(window.Hls.Events.MANIFEST_PARSED, () => bgVid.play().catch(() => {}));
        }
      } else {
        vid.src = data.videoUrl;
        vid.play().catch(() => {});
        if (bgVid) {
          bgVid.src = data.videoUrl;
          bgVid.play().catch(() => {});
        }
      }
      vid.classList.remove('hidden');
      updateLyricsVideoBackdrop();
      $('fullArtwork').classList.add('hidden');
      $('canvasBadge').classList.remove('hidden');
      $('miniVideoThumb').classList.remove('hidden');
    } catch (_) {}
  }

  // --------------------------------------------------------------------------
  // Lyrics + Tempo + Time-Shift + 60/120fps Word-by-Word Sweep
  // --------------------------------------------------------------------------
  function getTrackLyricSync(track) {
    const k = syncKey(track);
    const saved = (appState.lyricSync && appState.lyricSync[k]) || {};
    const defaultSpeed = (appState.lyricsData && Number(appState.lyricsData.detectedSpeed)) || 1.0;
    return {
      speed: Number(saved.speed ?? defaultSpeed),
      offsetSec: Number(saved.offsetSec ?? 0),
    };
  }

  function updateLyricsDirBtnUi() {
    const btn = $('lyricsDirBtn');
    if (btn) btn.textContent = appState.lyricsSweepMode === 'side' ? '→ Сбоку' : '↓ Сверху';
  }
  updateLyricsDirBtnUi();
  if ($('lyricsDirBtn')) {
    $('lyricsDirBtn').addEventListener('click', () => {
      appState.lyricsSweepMode = appState.lyricsSweepMode === 'side' ? 'top' : 'side';
      try { localStorage.setItem('vm_lyrics_sweep_mode', appState.lyricsSweepMode); } catch (_) {}
      updateLyricsDirBtnUi();
      if (appState.lyricsData && appState.lyricsData.lines && appState.lyricsData.lines.length) {
        renderLoadedLyrics(appState.lyricsData, appState.currentTrack);
      }
    });
  }

  function renderLoadedLyrics(data, track) {
    const container = $('lyricsContainer');
    container.innerHTML = '';
    appState.activeLineIndex = -1;
    const hasDuet = data.lines.some((l) => l.speakerSide === 1);
    const useSide = appState.lyricsSweepMode === 'side';
    container.classList.toggle('has-duet', hasDuet);
    data.lines.forEach((line, idx) => {
      const p = document.createElement('div');
      p.className = 'lyric-line';
      if (hasDuet && line.speakerSide === 1) p.classList.add('right');
      p.dataset.idx = String(idx);
      if (data.synced && useSide && Array.isArray(line.words) && line.words.length) {
        p.classList.add('upcoming');
        line.words.forEach((w) => {
          const span = document.createElement('span');
          span.className = 'lyric-word';
          const blurSpan = document.createElement('span');
          blurSpan.className = 'lw-blur';
          blurSpan.textContent = w.text;
          const sharpSpan = document.createElement('span');
          sharpSpan.className = 'lw-sharp';
          sharpSpan.setAttribute('aria-hidden', 'true');
          sharpSpan.textContent = w.text;
          span.appendChild(blurSpan);
          span.appendChild(sharpSpan);
          p.appendChild(span);
        });
      } else if (data.synced) {
        p.classList.add('upcoming');
        const wrap = document.createElement('span');
        wrap.className = 'll-wrap';
        const blurSpan = document.createElement('span');
        blurSpan.className = 'll-blur';
        blurSpan.textContent = line.text;
        const sharpSpan = document.createElement('span');
        sharpSpan.className = 'll-sharp';
        sharpSpan.setAttribute('aria-hidden', 'true');
        sharpSpan.textContent = line.text;
        wrap.appendChild(blurSpan);
        wrap.appendChild(sharpSpan);
        p.appendChild(wrap);
      } else {
        p.classList.add('plain');
        p.textContent = line.text;
      }
      if (data.synced && track) {
        p.addEventListener('click', () => {
          const { speed, offsetSec } = getTrackLyricSync(track);
          const targetSec = Math.max(0, (line.timeMs / 1000) / speed - offsetSec);
          audioEl.currentTime = targetSec;
          if (audioEl.paused) audioEl.play().catch(() => {});
          syncLyricsFrame();
        });
      }
      container.appendChild(p);
    });
    syncLyricsFrame();
  }

  async function loadLyricsForTrack(track) {
    const container = $('lyricsContainer');
    container.innerHTML = '<p class="lyrics-placeholder">Ищем синхронизированный текст...</p>';
    $('lyricsSourceBadge').classList.add('hidden');
    appState.lyricsData = null;
    appState.activeLineIndex = -1;

    try {
      const q = `title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}&durationMs=${track.durationMs || 0}`;
      const res = await fetch(`/api/lyrics?${q}`);
      const data = await res.json();
      if (trackKey(appState.currentTrack) !== trackKey(track)) return;

      appState.lyricsData = data;

      if (!data.lines || !data.lines.length) {
        container.innerHTML = '<p class="lyrics-placeholder">Текст песни не найден</p>';
        return;
      }
      $('lyricsSourceBadge').textContent = `${data.source || 'LRCLIB'} ${data.synced ? '• LIVE SYNC' : '• ТЕКСТ'}`;
      $('lyricsSourceBadge').classList.remove('hidden');

      renderLoadedLyrics(data, track);
    } catch (_) {
      container.innerHTML = '<p class="lyrics-placeholder">Не удалось загрузить текст</p>';
    }
  }

  function syncLyricsFrame() {
    const data = appState.lyricsData;
    if (!data || !data.synced || !data.lines || !data.lines.length || !appState.currentTrack) return;

    const { speed, offsetSec } = getTrackLyricSync(appState.currentTrack);
    const virtualMs = (audioEl.currentTime + offsetSec) * 1000 * speed + 120 * speed;
    const lines = data.lines;
    const useSide = appState.lyricsSweepMode === 'side';

    let activeIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (virtualMs >= lines[i].timeMs) activeIdx = i;
      else break;
    }

    const domLines = $('lyricsContainer').children;
    if (activeIdx !== appState.activeLineIndex) {
      appState.activeLineIndex = activeIdx;
      for (let i = 0; i < domLines.length; i++) {
        const el = domLines[i];
        const isPast = activeIdx >= 0 && i < activeIdx;
        const isUpcoming = activeIdx < 0 || i > activeIdx;
        const dist = activeIdx < 0 ? i + 1 : Math.abs(i - activeIdx);
        el.classList.toggle('active', i === activeIdx);
        el.classList.toggle('past', isPast);
        el.classList.toggle('upcoming', isUpcoming);
        el.classList.toggle('far', i !== activeIdx && dist >= 2);
        if (i !== activeIdx) {
          el.classList.remove('line-done');
          el.style.removeProperty('--lp1');
          el.style.removeProperty('--lp2');
          el.querySelectorAll('.lyric-word').forEach((w) => {
            w.classList.remove('active');
            w.classList.toggle('done', isPast);
            w.style.removeProperty('--p1');
            w.style.removeProperty('--p2');
          });
        }
      }
      if (activeIdx >= 0 && domLines[activeIdx]) {
        domLines[activeIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }

    if (activeIdx >= 0 && domLines[activeIdx]) {
      const el = domLines[activeIdx];
      const line = lines[activeIdx];
      const nextStart = (lines[activeIdx + 1] && lines[activeIdx + 1].timeMs > line.timeMs)
        ? lines[activeIdx + 1].timeMs
        : line.timeMs + 3400;
      const effectiveEnd = (line.endMs && line.endMs > line.timeMs + 280)
        ? Math.min(line.endMs, nextStart)
        : nextStart;

      if (useSide && Array.isArray(line.words) && line.words.length) {
        const spans = el.querySelectorAll('.lyric-word');
        const words = line.words;
        for (let wIdx = 0; wIdx < words.length; wIdx++) {
          const span = spans[wIdx];
          if (!span) continue;
          const wStart = words[wIdx].startMs;
          const wEnd = wIdx + 1 < words.length ? words[wIdx + 1].startMs : effectiveEnd;
          if (virtualMs >= wEnd) {
            span.classList.remove('active');
            span.classList.add('done');
            span.style.removeProperty('--p1');
            span.style.removeProperty('--p2');
          } else if (virtualMs >= wStart) {
            span.classList.remove('done');
            span.classList.add('active');
            const spanDur = Math.max(80, wEnd - wStart);
            const progress = Math.max(0, Math.min(1, (virtualMs - wStart) / spanDur));
            const feather = 26;
            const center = progress * (100 + feather) - feather / 2;
            const p1 = Math.max(0.1, Math.min(99.5, center - feather / 2));
            const p2 = Math.max(p1 + 0.3, Math.min(99.9, center + feather / 2));
            span.style.setProperty('--p1', `${p1.toFixed(1)}%`);
            span.style.setProperty('--p2', `${p2.toFixed(1)}%`);
          } else {
            span.classList.remove('active', 'done');
            span.style.removeProperty('--p1');
            span.style.removeProperty('--p2');
          }
        }
      } else {
        const lineDur = Math.max(450, effectiveEnd - line.timeMs);
        const progress = Math.max(0, Math.min(1, (virtualMs - line.timeMs) / lineDur));
        if (progress >= 0.998) {
          el.classList.add('line-done');
          el.style.removeProperty('--lp1');
          el.style.removeProperty('--lp2');
        } else {
          el.classList.remove('line-done');
          const feather = 34;
          const center = progress * (100 + feather) - feather / 2;
          const lp1 = Math.max(0.1, Math.min(99.5, center - feather / 2));
          const lp2 = Math.max(lp1 + 0.3, Math.min(99.9, center + feather / 2));
          el.style.setProperty('--lp1', `${lp1.toFixed(1)}%`);
          el.style.setProperty('--lp2', `${lp2.toFixed(1)}%`);
        }
      }
    }
  }

  function updateLyricsRafLoop() {
    if (rafLyricsId) {
      cancelAnimationFrame(rafLyricsId);
      rafLyricsId = null;
    }
    const shouldRun =
      $('fullPlayer').classList.contains('open') &&
      appState.activePlayerPage === 1 &&
      appState.isPlaying;

    if (!shouldRun) return;
    const tick = () => {
      syncLyricsFrame();
      if ($('fullPlayer').classList.contains('open') && appState.activePlayerPage === 1 && appState.isPlaying) {
        rafLyricsId = requestAnimationFrame(tick);
      }
    };
    rafLyricsId = requestAnimationFrame(tick);
  }

  // --------------------------------------------------------------------------
  // UI Event Bindings
  // --------------------------------------------------------------------------
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchMainTab(Number(btn.dataset.tab)));
  });

  document.querySelectorAll('.subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchLibSubtab(Number(btn.dataset.subtab)));
  });

  document.querySelectorAll('.player-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchPlayerPage(Number(btn.dataset.ppage)));
  });

  $('headerThemeBtn').addEventListener('click', () => {
    appState.theme = appState.theme === 'violet' ? 'blue' : 'violet';
    applyThemeAndGlass();
    scheduleServerSync();
    showToast(appState.theme === 'blue' ? 'Тема: Чёрно-синяя' : 'Тема: Чёрно-фиолетовая');
  });

  document.querySelectorAll('.theme-card').forEach((card) => {
    card.addEventListener('click', () => {
      appState.theme = card.dataset.theme === 'blue' ? 'blue' : 'violet';
      applyThemeAndGlass();
      scheduleServerSync();
    });
  });

  $('glassEnabledToggle').addEventListener('change', (e) => {
    appState.glass.enabled = e.target.checked;
    applyThemeAndGlass();
    scheduleServerSync();
  });

  $('glassAlphaSlider').addEventListener('input', (e) => {
    appState.glass.transparency = Number(e.target.value) / 100;
    applyThemeAndGlass();
  });
  $('glassAlphaSlider').addEventListener('change', scheduleServerSync);

  $('glassBlurSlider').addEventListener('input', (e) => {
    appState.glass.blurPx = Number(e.target.value);
    applyThemeAndGlass();
  });
  $('glassBlurSlider').addEventListener('change', scheduleServerSync);

  document.querySelectorAll('#glassPresetChips .preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      appState.glass.enabled = true;
      appState.glass.transparency = Number(chip.dataset.alpha);
      appState.glass.blurPx = Number(chip.dataset.blur);
      applyThemeAndGlass();
      scheduleServerSync();
    });
  });

  $('canvasEnabledToggle').addEventListener('change', (e) => {
    appState.canvasEnabled = e.target.checked;
    scheduleServerSync();
    if (!appState.canvasEnabled) {
      appState.canvasVideoUrl = null;
      $('fullPlayer').classList.remove('lyrics-canvas-active');
      const vid = $('canvasVideo');
      vid.pause();
      vid.classList.add('hidden');
      const bgVid = $('canvasLyricsBgVideo');
      if (bgVid) {
        bgVid.pause();
        bgVid.classList.add('hidden');
      }
      $('canvasBadge').classList.add('hidden');
      $('miniVideoThumb').classList.add('hidden');
      $('fullArtwork').classList.remove('hidden');
    } else if (appState.currentTrack) {
      loadCanvasForTrack(appState.currentTrack);
    }
  });

  $('eqEnabledToggle').addEventListener('change', (e) => {
    appState.eqEnabled = e.target.checked;
    applyEqUi();
    scheduleServerSync();
  });

  document.querySelectorAll('#eqPresetChips .preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const key = chip.dataset.preset;
      if (!EQ_PRESETS[key]) return;
      appState.eqPreset = key;
      appState.eqBands = EQ_PRESETS[key].slice();
      applyEqUi();
      scheduleServerSync();
    });
  });

  document.querySelectorAll('.eq-vslider').forEach((sl) => {
    sl.addEventListener('input', () => {
      const idx = Number(sl.dataset.band);
      appState.eqBands[idx] = Number(sl.value);
      appState.eqPreset = 'custom';
      applyEqUi();
    });
    sl.addEventListener('change', scheduleServerSync);
  });

  // Search & Genres
  $('searchInput').addEventListener('input', (e) => {
    $('clearSearchBtn').classList.toggle('hidden', !e.target.value);
  });
  $('searchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchTracks($('searchInput').value);
  });
  $('searchSubmitBtn').addEventListener('click', () => searchTracks($('searchInput').value));
  $('clearSearchBtn').addEventListener('click', () => {
    $('searchInput').value = '';
    $('clearSearchBtn').classList.add('hidden');
  });

  document.querySelectorAll('.genre-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.genre-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      const q = chip.dataset.q;
      $('searchInput').value = '';
      $('clearSearchBtn').classList.add('hidden');
      searchTracks(q);
    });
  });

  // Smart Wave & Big Buttons
  $('waveRefreshBtn').addEventListener('click', () => loadRecommendations(true));
  $('wavePlayBtn').addEventListener('click', () => {
    if (!appState.waveTracks.length) {
      showToast('Волна ещё загружается...');
      return;
    }
    const mixed = smartShuffleList(appState.waveTracks);
    playFromQueue(mixed, 0, true);
  });
  $('homeSmartMixBtn').addEventListener('click', () => {
    const source = appState.homeTracks.length ? appState.homeTracks : appState.waveTracks;
    if (!source.length) return;
    playFromQueue(smartShuffleList(source), 0, false);
    showToast('Умный микс включён');
  });

  $('playAllFavBtn').addEventListener('click', () => {
    if (!appState.favorites.length) {
      showToast('В избранном пока пусто');
      return;
    }
    playFromQueue(appState.favorites, 0, true);
  });
  $('smartShuffleFavBtn').addEventListener('click', () => {
    if (!appState.favorites.length) {
      showToast('В избранном пока пусто');
      return;
    }
    playFromQueue(smartShuffleList(appState.favorites), 0, true);
    showToast('Умный микс по избранным');
  });

  // Playlist Detail & CRUD
  $('newPlaylistBtn').addEventListener('click', () => {
    pendingTrackToAdd = null;
    openCreatePlaylistModal();
  });
  $('detailBackBtn').addEventListener('click', closePlaylistDetail);
  $('detailRenameBtn').addEventListener('click', openRenamePlaylistModal);
  $('detailDeleteBtn').addEventListener('click', () => {
    const idx = appState.playlists.findIndex((p) => p.id === appState.activePlaylistId);
    if (idx < 0) return;
    const removed = appState.playlists.splice(idx, 1)[0];
    closePlaylistDetail();
    scheduleServerSync();
    renderPlaylists();
    showToast(`Плейлист «${removed.name}» удалён`);
  });
  $('detailPlayBtn').addEventListener('click', () => {
    const pl = appState.playlists.find((p) => p.id === appState.activePlaylistId);
    if (!pl || !pl.tracks.length) return showToast('Плейлист пуст');
    playFromQueue(pl.tracks, 0, true);
  });
  $('detailShuffleBtn').addEventListener('click', () => {
    const pl = appState.playlists.find((p) => p.id === appState.activePlaylistId);
    if (!pl || !pl.tracks.length) return showToast('Плейлист пуст');
    playFromQueue(smartShuffleList(pl.tracks), 0, true);
  });

  // Player Triggers
  $('miniOpenTrigger').addEventListener('click', openFullPlayer);
  $('miniArt').addEventListener('click', openFullPlayer);
  $('playerCloseBtn').addEventListener('click', closeFullPlayer);
  $('miniPlayBtn').addEventListener('click', togglePlayPause);
  $('fullPlayBtn').addEventListener('click', togglePlayPause);
  $('miniNextBtn').addEventListener('click', () => playNext(false));
  $('fullNextBtn').addEventListener('click', () => playNext(false));
  $('fullPrevBtn').addEventListener('click', playPrev);
  $('miniFavBtn').addEventListener('click', () => toggleFavorite(appState.currentTrack, $('miniFavBtn')));
  $('fullFavBtn').addEventListener('click', () => toggleFavorite(appState.currentTrack, $('fullFavBtn')));
  $('playerAddToPlaylistBtn').addEventListener('click', () => openAddToPlaylistModal(appState.currentTrack));

  $('repeatOneBtn').addEventListener('click', () => {
    appState.repeatOne = !appState.repeatOne;
    $('repeatOneBtn').classList.toggle('active', appState.repeatOne);
    showToast(appState.repeatOne ? 'Повтор одного трека включён' : 'Повтор одного трека выключен');
  });

  $('speedControlStrip').addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  $('speedToggleBtn').addEventListener('click', () => {
    $('speedControlStrip').classList.toggle('hidden');
    applyPlaybackRate();
  });
  document.querySelectorAll('.speed-chip[data-rate]').forEach((chip) => {
    chip.addEventListener('click', () => {
      appState.playbackRate = Number(chip.dataset.rate) || 1.0;
      applyPlaybackRate();
      scheduleServerSync();
    });
  });
  document.querySelectorAll('.speed-chip[data-speed-step]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const step = Number(chip.dataset.speedStep) || 0;
      appState.playbackRate = Math.max(0.5, Math.min(2.0, Math.round((appState.playbackRate + step) * 100) / 100));
      applyPlaybackRate();
      scheduleServerSync();
    });
  });
  $('pitchShiftBtn').addEventListener('click', () => {
    appState.pitchMode = !appState.pitchMode;
    applyPlaybackRate();
    scheduleServerSync();
    showToast(appState.pitchMode ? 'Режим тона (Nightcore / Slowed) включён' : 'Обычный тон голоса');
  });

  $('abLoopBtn').addEventListener('click', () => {
    const cur = audioEl.currentTime || 0;
    if (appState.abLoop.a === null) {
      appState.abLoop = { a: cur, b: null };
      showToast(`Точка A установлена (${formatTime(cur)}). Нажмите ещё раз для точки B.`);
    } else if (appState.abLoop.b === null) {
      if (cur <= appState.abLoop.a + 0.4) {
        showToast('Точка B должна быть позже точки A');
        return;
      }
      appState.abLoop.b = cur;
      audioEl.currentTime = appState.abLoop.a;
      showToast(`Петля A–B: ${formatTime(appState.abLoop.a)} – ${formatTime(cur)}`);
    } else {
      appState.abLoop = { a: null, b: null };
      showToast('Петля A–B сброшена');
    }
    updateAbLoopUi();
  });

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('play', togglePlayPause);
      navigator.mediaSession.setActionHandler('pause', togglePlayPause);
      navigator.mediaSession.setActionHandler('nexttrack', () => playNext(false));
      navigator.mediaSession.setActionHandler('previoustrack', playPrev);
    } catch (_) {}
  }

  // --------------------------------------------------------------------------
  // Boot
  // --------------------------------------------------------------------------
  async function boot() {
    applyThemeAndGlass();
    applyEqUi();
    applyPlaybackRate();
    await initTelegramSession();
    loadRecommendations(false);
    searchTracks('Top Hits 2025');
  }

  boot();
})();
