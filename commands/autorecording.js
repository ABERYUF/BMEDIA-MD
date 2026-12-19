// commands/autorecording.js (ESM)
// Owner-only controls for automatic 'recording audio...' presence.
import fs from 'fs';
import path from 'path';
import { isOwner } from '../checks/isOwner.js';

const CONTROL_DIR = path.resolve(process.cwd(), 'control');
const CONFIG_FILE = path.join(CONTROL_DIR, 'config.json');

function readConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeConfig(config) {
  fs.mkdirSync(CONTROL_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

export default {
  name: 'autorecording',
  aliases: ['autorecord', 'recordingmode'],
  category: 'OWNER',
  description: 'Automatic recording presence (8–20 seconds).',
  async execute(ctx) {
    const { sock, m, from, args, prefix } = ctx;
    if (!(await isOwner(m, sock))) {
      return sock.sendMessage(from, { text: '❌ Owner only.' }, { quoted: m });
    }

    const sub = String(args?.[0] || 'status').toLowerCase();
    const config = readConfig();
    config.autoRecording ||= { enabled: false };

    if (sub === 'on' || sub === 'off') {
      config.autoRecording.enabled = sub === 'on';
      writeConfig(config);
      return sock.sendMessage(from, {
        text: sub === 'on' ? '🎙️ AutoRecording enabled (8–20s).' : '✅ AutoRecording disabled.'
      }, { quoted: m });
    }

    if (sub === 'status') {
      return sock.sendMessage(from, {
        text: `🎙️ AutoRecording: ${config.autoRecording.enabled ? 'ON ✅' : 'OFF ❌'}\n\n${prefix}autorecording on\n${prefix}autorecording off\n${prefix}autorecording status`
      }, { quoted: m });
    }

    return sock.sendMessage(from, {
      text: `❌ Usage: ${prefix}autorecording on|off|status`
    }, { quoted: m });
  }
};
