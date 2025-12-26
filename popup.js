/* global chrome, browser */

const api = typeof browser !== 'undefined' ? browser : chrome;

const contextLine = document.getElementById('context-line');
const overlayToggle = document.getElementById('overlay-toggle');
const hostBtn = document.getElementById('host-btn');
const applyAnswerBtn = document.getElementById('apply-answer');
const joinBtn = document.getElementById('join-btn');
const leaveBtn = document.getElementById('leave-btn');
const hostOfferEl = document.getElementById('host-offer');
const hostAnswerEl = document.getElementById('host-answer');
const memberOfferEl = document.getElementById('member-offer');
const memberAnswerEl = document.getElementById('member-answer');

function getActiveTab() {
  return new Promise(resolve => {
    api.tabs.query({ active: true, currentWindow: true }, tabs => resolve(tabs[0]));
  });
}

async function sendToActiveTab(payload) {
  const tab = await getActiveTab();
  if (!tab) throw new Error('No active tab');
  if (!tab.url || !tab.url.includes('/web/')) {
    return { error: 'Open a Jellyfin /web playback tab first.' };
  }
  return new Promise(resolve => {
    api.tabs.sendMessage(tab.id, payload, response => {
      if (api.runtime.lastError) {
        resolve({ error: api.runtime.lastError.message });
      } else {
        resolve(response || {});
      }
    });
  });
}

function setStatus(text) {
  contextLine.textContent = text;
}

async function refreshContext() {
  try {
    const res = await sendToActiveTab({ action: 'GET_CONTEXT' });
    if (res.error) {
      setStatus(`Error: ${res.error}`);
      return;
    }
    const { role, overlayVisible } = res;
    overlayToggle.checked = overlayVisible !== false;
    switch (role) {
      case 'host':
        setStatus('Hosting');
        break;
      case 'member':
        setStatus('Joined as member');
        break;
      default:
        setStatus('Not in a room');
        break;
    }
  } catch (err) {
    setStatus(`Failed to reach tab: ${err.message}`);
  }
}

function bindUi() {
  hostBtn.onclick = async () => {
    hostOfferEl.value = '';
    const res = await sendToActiveTab({ action: 'HOST_CREATE_OFFER' });
    if (res.error) {
      setStatus(`Host failed: ${res.error}`);
    } else {
      hostOfferEl.value = res.offer || '';
      setStatus('Share the room password with your friend.');
    }
  };

  applyAnswerBtn.onclick = async () => {
    const answer = hostAnswerEl.value.trim();
    if (!answer) {
      setStatus('Paste the member code first.');
      return;
    }
    const res = await sendToActiveTab({ action: 'HOST_APPLY_ANSWER', answer });
    if (res.error) setStatus(`Apply failed: ${res.error}`);
    else setStatus('Return code applied. Waiting for channel to open...');
  };

  joinBtn.onclick = async () => {
    const offer = memberOfferEl.value.trim();
    if (!offer) {
      setStatus('Paste the host password first.');
      return;
    }
    const res = await sendToActiveTab({ action: 'MEMBER_ACCEPT_OFFER', offer });
    if (res.error) {
      setStatus(`Join failed: ${res.error}`);
    } else {
      memberAnswerEl.value = res.answer || '';
      setStatus('Send the code back to the host.');
    }
  };

  leaveBtn.onclick = async () => {
    await sendToActiveTab({ action: 'LEAVE_ROOM' });
    setStatus('Left room');
  };

  overlayToggle.onchange = async () => {
    await sendToActiveTab({ action: 'TOGGLE_OVERLAY', visible: overlayToggle.checked });
  };
}

bindUi();
refreshContext();
