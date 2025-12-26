/* global chrome, browser */

const api = typeof browser !== 'undefined' ? browser : chrome;

const ROLE_NONE = 'none';
const ROLE_HOST = 'host';
const ROLE_MEMBER = 'member';
const SEEK_THRESHOLD = 0.25; // seconds
const LOG_PREFIX = '[Jellyfin Sync/content]';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

let activeRole = ROLE_NONE;
let activeRoomId = null;
let mediaElement = null;
let pendingState = null;
let hostCleanup = null;
let pc = null;
let dc = null;
let overlay;
let overlayVisible = true;
let overlayStatus = 'idle';

function log(...args) {
  console.log(LOG_PREFIX, ...args);
}

function throttle(fn, wait) {
  let last = 0;
  let timer;
  return (...args) => {
    const now = Date.now();
    const remaining = wait - (now - last);
    if (remaining <= 0) {
      last = now;
      fn(...args);
    } else {
      clearTimeout(timer);
      timer = setTimeout(() => {
        last = Date.now();
        fn(...args);
      }, remaining);
    }
  };
}

function findMediaElement() {
  return (
    document.querySelector('.videoPlayerContainer video.htmlvideoplayer') ||
    document.querySelector('.videoPlayerContainer video') ||
    document.querySelector('video')
  );
}

function resetHostListeners() {
  if (hostCleanup) {
    hostCleanup();
    hostCleanup = null;
  }
}

function closePeer() {
  try {
    dc?.close();
  } catch (e) {
    log('Error closing dc', e);
  }
  try {
    pc?.close();
  } catch (e) {
    log('Error closing pc', e);
  }
  dc = null;
  pc = null;
  updateOverlay('idle');
}

function setRole(role, roomId) {
  activeRole = role || ROLE_NONE;
  activeRoomId = roomId || null;
  log('Set role', activeRole, activeRoomId);

  if (activeRole !== ROLE_HOST) {
    resetHostListeners();
  }
  ensureMediaElement();

  if (activeRole === ROLE_HOST && mediaElement && dc && dc.readyState === 'open') {
    attachHostListeners();
    sendHostUpdate('SNAPSHOT');
  }
}

function buildState(type) {
  const now = Date.now();
  const elem = mediaElement;
  return {
    type,
    time: elem ? elem.currentTime || 0 : 0,
    paused: elem ? elem.paused : true,
    playbackRate: elem ? elem.playbackRate || 1 : 1,
    timestamp: now
  };
}

function sendHostUpdate(type) {
  if (activeRole !== ROLE_HOST || !activeRoomId || !dc || dc.readyState !== 'open') return;
  const state = buildState(type);
  log('Host update', type, state);
  try {
    dc.send(JSON.stringify({ type: 'ROOM_COMMAND', roomId: activeRoomId, state }));
  } catch (e) {
    log('Failed to send host update', e);
  }
}

const sendThrottledSync = throttle(() => {
  if (mediaElement && !mediaElement.paused) {
    sendHostUpdate('TIME_SYNC');
  }
}, 400);

function applyState(state) {
  if (!state || activeRole !== ROLE_MEMBER) return;
  const elem = mediaElement || findMediaElement();

  if (!elem) {
    log('No media element yet, queueing state', state);
    pendingState = state;
    return;
  }

  mediaElement = elem;

  const rate = state.playbackRate || 1;
  if (elem.playbackRate !== rate) {
    elem.playbackRate = rate;
  }

  // Use host-reported time directly. Avoid wall-clock drift between devices causing large offsets.
  const expectedTime = Number.isFinite(state.time) ? state.time : null;

  if (expectedTime != null) {
    const delta = Math.abs((elem.currentTime || 0) - expectedTime);
    log('Apply state timing', { type: state.type, expectedTime, current: elem.currentTime, delta });
    if (delta > SEEK_THRESHOLD) {
      elem.currentTime = expectedTime;
    }
  }

  if (state.type === 'PAUSE') {
    log('Apply pause');
    elem.pause();
    updateOverlay('synced');
    return;
  }

  if (state.type === 'SEEK') {
    log('Apply seek', { expectedTime, paused: state.paused });
    if (state.paused) {
      elem.pause();
    }
    elem.currentTime = expectedTime ?? state.time ?? elem.currentTime;
    if (!state.paused) {
      elem.play().catch(() => {});
    }
    updateOverlay('synced');
    return;
  }

  if (!state.paused) {
    log('Apply play');
    elem.play().catch(() => {});
  } else {
    log('Apply pause (from state)');
    elem.pause();
  }
  updateOverlay('synced');
}

function ensureMediaElement() {
  const found = findMediaElement();
  if (found && found !== mediaElement) {
    log('Media element found', found);
    resetHostListeners();
    mediaElement = found;
    if (activeRole === ROLE_HOST && dc && dc.readyState === 'open') {
      attachHostListeners();
      sendHostUpdate('SNAPSHOT');
    } else if (pendingState) {
      applyState(pendingState);
      pendingState = null;
    }
  } else if (!found) {
    if (mediaElement) {
      log('Media element missing, cleaning listeners');
      resetHostListeners();
    } else {
      log('Media element missing');
    }
    mediaElement = null;
  }
}

function attachHostListeners() {
  if (!mediaElement) return;
  log('Attach host listeners');

  const onPlay = () => sendHostUpdate('PLAY');
  const onPause = () => sendHostUpdate('PAUSE');
  const onSeeking = () => sendHostUpdate('SEEK');
  const onSeeked = () => sendHostUpdate('SEEK');
  const onRateChange = () => sendHostUpdate('RATE');
  const onEnded = () => sendHostUpdate('PAUSE');
  const onTimeUpdate = () => sendThrottledSync();

  mediaElement.addEventListener('play', onPlay);
  mediaElement.addEventListener('pause', onPause);
  mediaElement.addEventListener('seeking', onSeeking);
  mediaElement.addEventListener('seeked', onSeeked);
  mediaElement.addEventListener('ratechange', onRateChange);
  mediaElement.addEventListener('ended', onEnded);
  mediaElement.addEventListener('timeupdate', onTimeUpdate);

  hostCleanup = () => {
    const target = mediaElement;
    if (!target) return;
    log('Remove host listeners');
    target.removeEventListener('play', onPlay);
    target.removeEventListener('pause', onPause);
    target.removeEventListener('seeking', onSeeking);
    target.removeEventListener('seeked', onSeeked);
    target.removeEventListener('ratechange', onRateChange);
    target.removeEventListener('ended', onEnded);
    target.removeEventListener('timeupdate', onTimeUpdate);
  };
}

// overlay helpers
function ensureOverlay() {
  if (overlay) return;
  overlay = document.createElement('div');
  overlay.style.position = 'fixed';
  overlay.style.bottom = '10px';
  overlay.style.right = '10px';
  overlay.style.padding = '6px 10px';
  overlay.style.borderRadius = '6px';
  overlay.style.fontSize = '12px';
  overlay.style.fontFamily = 'sans-serif';
  overlay.style.background = 'rgba(0,0,0,0.55)';
  overlay.style.color = '#9acd32';
  overlay.style.zIndex = 999999;
  overlay.style.pointerEvents = 'none';
  overlay.textContent = 'Jellyfin Sync: idle';
  document.body.appendChild(overlay);
}

function updateOverlay(state) {
  overlayStatus = state;
  if (!overlayVisible) {
    overlay?.setAttribute('hidden', 'true');
    return;
  }
  ensureOverlay();
  overlay.removeAttribute('hidden');
  let text = 'idle';
  let color = '#9acd32';
  switch (state) {
    case 'waiting':
      text = 'waiting...';
      color = '#f0c674';
      break;
    case 'connecting':
      text = 'connecting...';
      color = '#f0c674';
      break;
    case 'synced':
      text = 'synced';
      color = '#9acd32';
      break;
    default:
      text = 'idle';
      color = '#f0c674';
  }
  overlay.textContent = `Jellyfin Sync (${activeRole || 'none'}): ${text}`;
  overlay.style.color = color;
}

api.storage.local.get('jellysync_overlay', res => {
  const val = res?.jellysync_overlay;
  if (typeof val === 'boolean') overlayVisible = val;
  updateOverlay('idle');
});

// WebRTC helpers
function createPeerConnectionBase() {
  const conn = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  conn.oniceconnectionstatechange = () => {
    const st = conn.iceConnectionState;
    if (st === 'connected' || st === 'completed') updateOverlay('synced');
    else if (st === 'checking') updateOverlay('connecting');
    else if (st === 'disconnected' || st === 'failed') updateOverlay('waiting');
  };
  return conn;
}

function waitForIceCompletion(conn, timeoutMs = 4000) {
  if (conn.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const timeout = setTimeout(resolve, timeoutMs);
    conn.addEventListener('icegatheringstatechange', () => {
      if (conn.iceGatheringState === 'complete') {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
}

function encodeSignal(payload) {
  return btoa(JSON.stringify(payload));
}

function decodeSignal(encoded) {
  return JSON.parse(atob(encoded));
}

async function createHostOffer(roomId) {
  closePeer();
  resetHostListeners();
  setRole(ROLE_HOST, roomId);

  pc = createPeerConnectionBase();
  dc = pc.createDataChannel('sync');

  dc.onopen = () => {
    log('Host data channel open');
    updateOverlay('synced');
    if (mediaElement) {
      attachHostListeners();
      sendHostUpdate('SNAPSHOT');
    }
  };
  dc.onclose = () => {
    log('Host data channel closed');
    updateOverlay('waiting');
  };
  dc.onerror = err => log('Host data channel error', err);

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceCompletion(pc);

  updateOverlay('connecting');
  const payload = encodeSignal({ roomId, sdp: pc.localDescription });
  log('Host offer created', roomId);
  return payload;
}

async function applyHostAnswer(encodedAnswer) {
  if (!pc || activeRole !== ROLE_HOST) {
    throw new Error('Host connection is not initialized');
  }
  const { roomId, sdp } = decodeSignal(encodedAnswer);
  if (roomId !== activeRoomId) {
    throw new Error('Answer room does not match this host room');
  }
  await pc.setRemoteDescription(sdp);
  updateOverlay('synced');
  log('Host applied answer', roomId);
}

async function createMemberAnswer(encodedOffer) {
  closePeer();
  resetHostListeners();

  const payload = decodeSignal(encodedOffer);
  const { roomId, sdp } = payload;
  if (!roomId || !sdp) {
    throw new Error('Password is missing required data');
  }

  setRole(ROLE_MEMBER, roomId);

  pc = createPeerConnectionBase();
  pc.ondatachannel = ev => {
    dc = ev.channel;
    log('Member data channel received');
    dc.onmessage = evt => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'ROOM_COMMAND' && msg.roomId === activeRoomId) {
          applyState(msg.state);
        } else if (msg.type === 'ROOM_CLOSED') {
          leaveRoom();
        }
      } catch (e) {
        log('Failed to parse message', e);
      }
    };
    dc.onclose = () => {
      log('Member data channel closed');
      updateOverlay('waiting');
    };
    dc.onerror = err => log('Member data channel error', err);
  };
  pc.onconnectionstatechange = () => {
    log('Member connection state', pc.connectionState);
    if (pc.connectionState === 'connected') updateOverlay('synced');
  };

  await pc.setRemoteDescription(sdp);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceCompletion(pc);
  updateOverlay('connecting');

  const answerPayload = encodeSignal({ roomId, sdp: pc.localDescription });
  log('Member answer created', roomId);
  return answerPayload;
}

function leaveRoom() {
  log('Leaving room');
  resetHostListeners();
  closePeer();
  setRole(ROLE_NONE, null);
  updateOverlay('idle');
}

function handleMessage(message, sender, sendResponse) {
  const { action } = message || {};
  log('Message received', message);
  (async () => {
    try {
      switch (action) {
        case 'GET_CONTEXT':
          sendResponse({ role: activeRole, roomId: activeRoomId, overlayVisible });
          break;
        case 'HOST_CREATE_OFFER': {
          const roomId = message.roomId || Math.random().toString(36).slice(2, 8).toUpperCase();
          const offer = await createHostOffer(roomId);
          sendResponse({ offer, roomId });
          break;
        }
        case 'HOST_APPLY_ANSWER': {
          await applyHostAnswer(message.answer);
          sendResponse({ ok: true });
          break;
        }
        case 'MEMBER_ACCEPT_OFFER': {
          const answer = await createMemberAnswer(message.offer);
          sendResponse({ answer, roomId: activeRoomId });
          break;
        }
        case 'LEAVE_ROOM':
          leaveRoom();
          sendResponse({ ok: true });
          break;
        case 'TOGGLE_OVERLAY':
          overlayVisible = !!message.visible;
          api.storage.local.set({ jellysync_overlay: overlayVisible });
          updateOverlay(overlayStatus);
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ error: 'Unsupported action in content script' });
      }
    } catch (e) {
      log('Error handling message', e);
      sendResponse({ error: e.message || String(e) });
    }
  })();
  return true;
}

api.runtime.onMessage.addListener(handleMessage);

const observer = new MutationObserver(ensureMediaElement);

function startObserver() {
  if (document.body) {
    log('Starting observer on body');
    observer.observe(document.body, { childList: true, subtree: true });
    ensureMediaElement();
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      log('Body ready, starting observer');
      observer.observe(document.body, { childList: true, subtree: true });
      ensureMediaElement();
    });
  }
}

startObserver();
log('Content script initialized');
