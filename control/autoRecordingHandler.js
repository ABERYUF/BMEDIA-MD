// control/autoRecordingHandler.js (ESM)
// Non-blocking automatic 'recording audio...' presence, randomized 8–20 seconds.
import fs from 'fs';
import path from 'path';

const CONFIG_FILE = path.resolve(process.cwd(), 'control', 'config.json');
const sessions = new Map(); // per-chat timers
const MIN_SECONDS = 8;
const MAX_SECONDS = 20;

function isEnabled() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return cfg?.autoRecording?.enabled === true;
  } catch {
    return false;
  }
}

function stopSession(jid, pause = true) {
  const session = sessions.get(jid);
  if (!session) return;
  clearTimeout(session.stopTimer);
  clearInterval(session.refreshTimer);
  sessions.delete(jid);
  if (pause) session.sock.sendPresenceUpdate('paused', jid).catch(() => {});
}

export async function handleAutoRecording(sock, m) {
  try {
    if (!m?.message || m?.key?.fromMe) return;
    const jid = m?.key?.remoteJid || m?.from;
    if (!jid || jid === 'status@broadcast') return;

    if (!isEnabled()) {
      stopSession(jid);
      return;
    }

    // Start a new window for each incoming message; don't run multiple timers in one chat.
    stopSession(jid, false);
    const seconds = Math.floor(Math.random() * (MAX_SECONDS - MIN_SECONDS + 1)) + MIN_SECONDS;
    const session = { sock, stopTimer: null, refreshTimer: null };
    sessions.set(jid, session);

    await sock.sendPresenceUpdate('recording', jid).catch(() => {});

    // Refresh presence periodically: some WhatsApp clients expire it early.
    session.refreshTimer = setInterval(() => {
      if (sessions.get(jid) !== session || !isEnabled()) {
        stopSession(jid);
        return;
      }
      sock.sendPresenceUpdate('recording', jid).catch(() => {});
    }, 4000);
    session.refreshTimer.unref?.();

    session.stopTimer = setTimeout(() => {
      if (sessions.get(jid) === session) stopSession(jid);
    }, seconds * 1000);
    session.stopTimer.unref?.();
  } catch (error) {
    console.log('[autorecording] handler error:', error?.message || error);
  }
}
