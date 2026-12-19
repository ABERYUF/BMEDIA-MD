// commands/antidelete.js (ESM)

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { isOwner } from "../checks/isOwner.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Same store file used by control/antiDeleteHandler.js
const STORE_FILE = path.join(__dirname, "../control/antiDeleteStore.json");

function bare(id) {
  return String(id || "").split("@")[0].split(":")[0];
}

function tagOf(jid) {
  return `@${bare(jid)}`;
}

function ownerJidFromEnv(sock) {
  const envNum =
    process.env.OWNER_NUMBER ||
    process.env.OWNER ||
    process.env.BOT_OWNER ||
    "";

  const n = String(envNum).replace(/[^\d]/g, "");
  if (n) return `${n}@s.whatsapp.net`;

  const me = sock?.user?.id ? bare(sock.user.id).replace(/[^\d]/g, "") : "";
  if (me) return `${me}@s.whatsapp.net`;

  return null;
}

function normalizeDestinationJid(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;

  // Preserve WhatsApp group IDs.
  if (/@g\.us$/i.test(raw)) {
    const left = raw.replace(/@g\.us$/i, "").replace(/[^\d-]/g, "");
    return left ? `${left}@g.us` : null;
  }

  // Preserve normal user JIDs.
  if (/@s\.whatsapp\.net$/i.test(raw)) {
    const n = bare(raw).replace(/[^\d]/g, "");
    return n ? `${n}@s.whatsapp.net` : null;
  }

  // Number only -> user JID.
  const n = raw.replace(/[^\d]/g, "");
  return n ? `${n}@s.whatsapp.net` : null;
}

function normalizeScope(scope) {
  const s = String(scope || "").trim().toLowerCase();
  if (["all", "everywhere", "every"].includes(s)) return "all";
  if (["group", "groups", "gc"].includes(s)) return "groups";
  if (["private", "privates", "pm", "dm-only", "private-only"].includes(s)) return "private";
  return null;
}

function readStore() {
  const fallback = {
    enabled: false,
    mode: "dm",
    targetJid: null,
    scope: "all",
  };

  try {
    if (!fs.existsSync(STORE_FILE)) return fallback;

    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8") || "{}");

    return {
      enabled: Boolean(parsed.enabled),
      mode: ["dm", "current", "jid", "chat"].includes(parsed.mode) ? parsed.mode : "dm",
      targetJid: parsed.targetJid || null,
      scope: normalizeScope(parsed.scope) || "all",
    };
  } catch {
    return fallback;
  }
}

function writeStore(data) {
  const clean = {
    enabled: Boolean(data.enabled),
    mode: data.mode || "dm",
    targetJid: data.targetJid || null,
    scope: normalizeScope(data.scope) || "all",
  };

  fs.writeFileSync(STORE_FILE, JSON.stringify(clean, null, 2), "utf8");
  return clean;
}

function scopeLabel(scope) {
  if (scope === "groups") return "GROUPS ONLY";
  if (scope === "private") return "PRIVATE CHATS ONLY";
  return "EVERYWHERE";
}

function destinationLabel(store, sock) {
  if (!store.enabled) return "--";

  if (store.mode === "dm") {
    return ownerJidFromEnv(sock) || "Owner DM";
  }

  if (store.mode === "current" || store.mode === "jid") {
    return store.targetJid || "--";
  }

  // Legacy mode from older builds: original/source chat.
  if (store.mode === "chat") return "Original chat (legacy)";

  return "--";
}

function helpText(prefix = "") {
  const p = prefix || "";
  return (
    `\n\n*Scope:*\n` +
    `• ${p}antidelete all — receive deletes from everywhere\n` +
    `• ${p}antidelete groups — receive deletes from groups only\n` +
    `• ${p}antidelete private — receive deletes from private chats only\n\n` +
    `*Destination:*\n` +
    `• ${p}antidelete dm — send restored messages to owner DM\n` +
    `• ${p}antidelete current — send restored messages to this current chat\n` +
    `• ${p}antidelete <chat-jid/number> — send to a specific destination\n` +
    `• ${p}antidelete status — show current settings\n` +
    `• ${p}antidelete off — disable anti-delete`
  );
}

export default {
  name: "antidelete",
  aliases: ["adelete", "antidel"],
  category: "OWNER",
  description: "Owner-only: configure anti-delete destination and scope.",

  async execute(ctx) {
    const { sock, m, from, args = [], prefix = "" } = ctx;

    const sender =
      m?.sender ||
      m?.key?.participant ||
      m?.participant ||
      m?.key?.remoteJid ||
      "";

    if (!isOwner(m, sock)) {
      return sock.sendMessage(
        from,
        {
          text: `❌ Owner only.\n\n${tagOf(sender)}`,
          mentions: sender ? [sender] : [],
        },
        { quoted: m }
      );
    }

    const input = String(args[0] || "").trim().toLowerCase();
    const store = readStore();

    // STATUS
    if (!input || input === "status") {
      return sock.sendMessage(
        from,
        {
          text:
            `🛑 *ANTI-DELETE STATUS*\n\n` +
            `• Enabled: *${store.enabled ? "ON" : "OFF"}*\n` +
            `• Scope: *${scopeLabel(store.scope)}*\n` +
            `• Destination: *${destinationLabel(store, sock)}*` +
            helpText(prefix),
        },
        { quoted: m }
      );
    }

    // ON -> default destination DM. Preserve existing scope if already configured.
    if (input === "on") {
      const requestedScope = normalizeScope(args[1]);
      const next = writeStore({
        enabled: true,
        mode: "dm",
        targetJid: ownerJidFromEnv(sock),
        scope: requestedScope || store.scope || "all",
      });

      return sock.sendMessage(
        from,
        {
          text:
            `✅ Anti-delete enabled.\n` +
            `📨 Destination: *Owner DM*\n` +
            `🌍 Scope: *${scopeLabel(next.scope)}*` +
            helpText(prefix),
        },
        { quoted: m }
      );
    }

    // OFF
    if (input === "off") {
      writeStore({ ...store, enabled: false });

      return sock.sendMessage(
        from,
        { text: `✅ Anti-delete disabled.` },
        { quoted: m }
      );
    }

    // SCOPE ONLY: preserve destination and enable anti-delete.
    const scope = normalizeScope(input);
    if (scope) {
      const ownerJid = ownerJidFromEnv(sock);
      const next = writeStore({
        ...store,
        enabled: true,
        mode: store.mode || "dm",
        targetJid:
          store.mode === "dm"
            ? ownerJid
            : store.targetJid || ownerJid,
        scope,
      });

      return sock.sendMessage(
        from,
        {
          text:
            `✅ Anti-delete scope updated.\n` +
            `🌍 Scope: *${scopeLabel(next.scope)}*\n` +
            `📨 Destination: *${destinationLabel(next, sock)}*` +
            helpText(prefix),
        },
        { quoted: m }
      );
    }

    // OWNER DM DESTINATION
    if (["dm", "owner", "ownerdm"].includes(input)) {
      const ownerJid = ownerJidFromEnv(sock);
      const next = writeStore({
        ...store,
        enabled: true,
        mode: "dm",
        targetJid: ownerJid,
        scope: store.scope || "all",
      });

      return sock.sendMessage(
        from,
        {
          text:
            `✅ Anti-delete destination updated.\n` +
            `📨 Destination: *Owner DM*\n` +
            `🌍 Scope: *${scopeLabel(next.scope)}*` +
            helpText(prefix),
        },
        { quoted: m }
      );
    }

    // CURRENT CHAT DESTINATION (fixed to the chat where command is used)
    if (["current", "here", "this", "chat"].includes(input)) {
      const next = writeStore({
        ...store,
        enabled: true,
        mode: "current",
        targetJid: from,
        scope: store.scope || "all",
      });

      return sock.sendMessage(
        from,
        {
          text:
            `✅ Anti-delete destination updated.\n` +
            `📨 Destination: *Current chat*\n` +
            `🆔 ${from}\n` +
            `🌍 Scope: *${scopeLabel(next.scope)}*` +
            helpText(prefix),
        },
        { quoted: m }
      );
    }

    // CUSTOM DESTINATION
    const jid = normalizeDestinationJid(args[0]);
    if (jid) {
      const next = writeStore({
        ...store,
        enabled: true,
        mode: "jid",
        targetJid: jid,
        scope: store.scope || "all",
      });

      return sock.sendMessage(
        from,
        {
          text:
            `✅ Anti-delete destination updated.\n` +
            `📨 Destination: *${jid}*\n` +
            `🌍 Scope: *${scopeLabel(next.scope)}*` +
            helpText(prefix),
        },
        { quoted: m }
      );
    }

    return sock.sendMessage(
      from,
      {
        text:
          `❌ Invalid anti-delete option.` +
          helpText(prefix),
      },
      { quoted: m }
    );
  },
};
