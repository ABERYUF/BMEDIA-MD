// control/autoTypingHandler.js (ESM)

// Auto-typing presence handler (cosmetic).
// - Reads settings from: control/config.json
// - If enabled: whenever a message comes in, bot shows "typing..."
//   for a random 5–15 seconds
// - NOT for statuses

import fs from "fs";
import path from "path";

const CONTROL_DIR = path.resolve(process.cwd(), "control");
const CONFIG_FILE = path.join(CONTROL_DIR, "config.json");

function readConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    return raw?.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function isStatusJid(jid) {
  return jid === "status@broadcast";
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomTypingDelayMs() {
  // Random whole-second duration from 5s through 15s inclusive.
  const seconds = Math.floor(Math.random() * 11) + 5;
  return seconds * 1000;
}

export async function handleAutoTyping(sock, m) {
  try {
    if (!m?.message) return;
    if (m?.key?.fromMe) return;

    const remoteJid = m?.key?.remoteJid || m?.from;
    if (!remoteJid) return;

    // Not statuses.
    if (isStatusJid(remoteJid)) return;

    const cfg = readConfig();
    if (!cfg?.autoTyping?.enabled) return;

    const typingDelay = randomTypingDelayMs();

    await sock.sendPresenceUpdate("composing", remoteJid).catch(() => {});
    await sleep(typingDelay);
    await sock.sendPresenceUpdate("paused", remoteJid).catch(() => {});
  } catch (e) {
    console.log("[autotyping] handler error:", e?.message || e);
  }
}
