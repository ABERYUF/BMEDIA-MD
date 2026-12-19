// control/repoUpdateNotifier.js
// BMEDIA-MD read-only daily repository update checker.
// Uses the existing owner-only commands/update.js ONLY after an authenticated button press.
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isOwner } from "../checks/isOwner.js";

const ROOT = process.cwd();
const STATE_FILE = path.join(ROOT, "control", "repo-update-notify.json");
const INSTALLED_STATE_FILE = path.join(ROOT, "control", "repo-update.json");
const MINUTE_MS = 60_000;
const ACTION_PREFIX = "BMEDIA_REPO_UPDATE_";
let timer = null;
let running = false;
let socket = null;
let busyAction = false;

function ownerDm() {
  const number = String(process.env.OWNER_NUMBER || "").replace(/\D/g, "");
  return number ? `${number}@s.whatsapp.net` : "";
}
function zone() { return String(process.env.TIMEZONE || "Africa/Douala").trim(); }
function dateParts() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone(), year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const pick = key => parts.find(p => p.type === key)?.value || "";
  return { day: `${pick("year")}-${pick("month")}-${pick("day")}`, time: `${pick("hour")}:${pick("minute")}` };
}
async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return {}; }
}
async function writeJson(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(state, null, 2));
  await fs.rename(temp, file);
}
function git(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd: ROOT, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let error = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.on("data", chunk => { if (output.length < 10000) output += chunk.toString(); });
    child.stderr.on("data", chunk => { if (error.length < 3000) error += chunk.toString(); });
    child.on("error", e => { clearTimeout(timeout); reject(e); });
    child.on("close", code => {
      clearTimeout(timeout);
      if (code !== 0) return reject(new Error("git lookup failed (check REPO_URL and access permissions)"));
      resolve(output.trim());
    });
  });
}
async function getRemoteCommit() {
  const repo = String(process.env.REPO_URL || "").trim();
  const branch = String(process.env.REPO_BRANCH || "main").trim();
  if (!repo) return "";
  const output = await git(["ls-remote", "--heads", repo, `refs/heads/${branch}`]);
  const head = output.split(/\s+/)[0] || "";
  if (!/^[a-f0-9]{40,64}$/i.test(head)) throw new Error("Remote branch did not return a commit");
  return head;
}
async function getInstalledCommit() {
  const info = await readJson(INSTALLED_STATE_FILE);
  if (/^[a-f0-9]{40,64}$/i.test(info.currentCommit || "")) return info.currentCommit;
  try {
    const hash = await git(["rev-parse", "HEAD"]);
    if (/^[a-f0-9]{40,64}$/i.test(hash)) return hash;
  } catch {}
  return "";
}
async function sendNotice(sock, commit, token) {
  const to = ownerDm();
  const text = "🔔 *BMEDIA-MD UPDATE AVAILABLE*\n\nA newer repository version is available.\n\nUpdate the bot now?";
  const buttons = [
    { name: "quick_reply", buttonParamsJson: JSON.stringify({ display_text: "⬆️ Update", id: `${ACTION_PREFIX}APPLY_${token}` }) },
    { name: "quick_reply", buttonParamsJson: JSON.stringify({ display_text: "✖️ Cancel", id: `${ACTION_PREFIX}CANCEL_${token}` }) }
  ];
  try {
    await sock.relayMessage(to, {
      interactiveMessage: {
        body: { text },
        footer: { text: "BMEDIA-MD" },
        nativeFlowMessage: { messageVersion: 3, buttons }
      }
    }, { messageId: `BMEDIA_UPD_${Date.now()}` });
  } catch (e) {
    // Fallback to plain text: button rendering depends on client/platform.
    console.warn("[repo-notify] buttons unavailable; sending text notice:", e?.message || e);
    await sock.sendMessage(to, { text: `${text}\n\nUse your existing .update command to install.` });
  }
}
async function checkOnce() {
  if (running || !socket || !ownerDm()) return;
  running = true;
  try {
    const { day, time } = dateParts();
    if (time !== "06:30") return;
    const state = await readJson(STATE_FILE);
    if (state.lastCheckDay === day) return;
    // Mark only AFTER a successful repository lookup so temporary failures can retry within the minute.
    const remote = await getRemoteCommit();
    if (!remote) return;
    const installed = await getInstalledCommit();
    const next = { ...state, lastCheckDay: day };
    // First run on non-git deployments has no trustworthy local version.
    // Establish baseline without claiming an update exists.
    if (!installed && !state.baselineCommit) {
      next.baselineCommit = remote;
      await writeJson(STATE_FILE, next);
      console.log("[repo-notify] baseline established; no notification sent");
      return;
    }
    const baseline = installed || state.baselineCommit;
    if (installed) next.baselineCommit = installed;
    if (remote === baseline || remote === state.dismissedCommit || remote === state.notifiedCommit) {
      await writeJson(STATE_FILE, next);
      return;
    }
    const token = randomBytes(12).toString("hex");
    // Set pending before delivery: buttons can be clicked immediately.
    next.pending = { commit: remote, token };
    next.notifiedCommit = remote;
    await writeJson(STATE_FILE, next);
    try { await sendNotice(socket, remote, token); }
    catch (e) {
      delete next.pending;
      delete next.notifiedCommit;
      delete next.lastCheckDay;
      await writeJson(STATE_FILE, next);
      throw e;
    }
    console.log(`[repo-notify] update notice sent (${remote.slice(0, 7)})`);
  } catch (e) {
    console.warn("[repo-notify] check skipped:", e?.message || e);
  } finally { running = false; }
}
function extractButtonId(m) {
  let msg = m?.message || {};
  for (let i = 0; i < 4; i++) {
    const wrapped = msg?.ephemeralMessage?.message || msg?.viewOnceMessage?.message ||
      msg?.viewOnceMessageV2?.message || msg?.documentWithCaptionMessage?.message;
    if (!wrapped) break;
    msg = wrapped;
  }
  const direct = msg?.buttonsResponseMessage?.selectedButtonId ||
    msg?.templateButtonReplyMessage?.selectedId ||
    msg?.interactiveResponseMessage?.nativeFlowResponseMessage?.name;
  if (String(direct || "").startsWith(ACTION_PREFIX)) return direct;
  const params = msg?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
  if (params) {
    try {
      const obj = JSON.parse(params);
      const id = obj.id || obj.button_id || obj.selectedId || "";
      if (String(id).startsWith(ACTION_PREFIX)) return id;
    } catch {}
  }
  return "";
}

export function startRepoUpdateNotifier(sock) {
  socket = sock;
  if (timer) clearInterval(timer);
  timer = setInterval(() => { checkOnce().catch(() => {}); }, 15_000);
  timer.unref?.();
  checkOnce().catch(() => {});
}
export function stopRepoUpdateNotifier() {
  if (timer) clearInterval(timer);
  timer = null;
  socket = null;
}

// executeUpdate is supplied by index.js and invokes the EXISTING commands/update.js.
export async function handleRepoUpdateNoticeButton(sock, m, executeUpdate) {
  const id = extractButtonId(m);
  if (!id) return false;
  // Ignore forged/replayed actions, and never run updates for anyone other than the owner.
  if (!isOwner(m, sock) || m?.key?.remoteJid !== ownerDm()) return true;
  const state = await readJson(STATE_FILE);
  const pending = state.pending;
  if (!pending || !pending.token || !id.endsWith(`_${pending.token}`)) return true;
  if (id === `${ACTION_PREFIX}CANCEL_${pending.token}`) {
    state.dismissedCommit = pending.commit;
    delete state.pending;
    await writeJson(STATE_FILE, state);
    await sock.sendMessage(ownerDm(), { text: "✅ Update cancelled." });
    return true;
  }
  if (id === `${ACTION_PREFIX}APPLY_${pending.token}`) {
    if (busyAction) return true;
    busyAction = true;
    try {
      // Never install unless owner explicitly clicked Update.
      await executeUpdate();
    } catch (e) {
      console.error("[repo-notify] update action error:", e?.message || e);
      await sock.sendMessage(ownerDm(), { text: "❌ Update command could not start." }).catch(() => {});
    } finally { busyAction = false; }
    return true;
  }
  return true;
}
