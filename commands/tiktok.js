import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';

const UA = 'Mozilla/5.0';
const hostIs = (host, domain) => host === domain || host.endsWith('.' + domain);
const hostAllowed = (host, domains) => domains.some(d => hostIs(host, d));
const maxBytes = () => {
  const mb = Number(process.env.MAX_VIDEO_MB || 25);
  return (Number.isFinite(mb) && mb > 0 ? Math.min(mb, 100) : 25) * 1024 * 1024;
};
const clean = x => String(x ?? '').replace(/[\r\n\t]/g, ' ').slice(0, 350).trim();
function urlFor(raw, allowed) {
  if (typeof raw !== 'string') throw new Error('Invalid media URL');
  const u = new URL(raw.startsWith('//') ? 'https:' + raw : raw);
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !hostAllowed(u.hostname, allowed)) {
    throw new Error('Unsupported URL host');
  }
  return u;
}
function pickUrl(args) {
  return (args || []).join(' ').match(/https?:\/\/[^\s<>]+/i)?.[0] || '';
}
function mediaUrls(values, base) {
  const out = [];
  for (const v of values.flat(2)) {
    if (typeof v !== 'string' || !v.trim()) continue;
    try {
      const u = base ? new URL(v, base).href : (v.startsWith('//') ? 'https:' + v : v);
      urlFor(u, MEDIA_HOSTS);
      if (!out.includes(u)) out.push(u);
    } catch {}
  }
  return out.slice(0, 8);
}
function requestUrl(base, source, extra = {}) {
  const u = new URL(base);
  u.searchParams.set('url', source);
  for (const [key, val] of Object.entries(extra)) u.searchParams.set(key, val);
  return u.href;
}
async function request(raw, allowed, signal, accept) {
  let u = urlFor(raw, allowed);
  for (let i = 0; i < 5; i++) {
    const res = await fetch(u, { signal, redirect: 'manual', headers: { 'user-agent': UA, accept } });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!location) throw new Error('Redirect missing location');
      u = urlFor(new URL(location, u).href, allowed);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error('HTTP ' + res.status);
    }
    return res;
  }
  throw new Error('Too many redirects');
}
async function jsonRequest(raw, deadline) {
  const signal = AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - Date.now())));
  const allowed = [new URL(raw).hostname];
  const res = await request(raw, allowed, signal, 'application/json');
  const chunks = []; let size = 0;
  if (!res.body) throw new Error('Empty API response');
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('API response too large');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function diskGuard(dir) {
  if (typeof fs.statfsSync !== 'function') return;
  const st = fs.statfsSync(dir);
  if (st.blocks && (st.blocks - st.bfree) / st.blocks >= .95) throw new Error('Disk usage is too high (95% or more)');
}
function mediaType(file) {
  const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(16);
  try { fs.readSync(fd, b, 0, b.length, 0); } finally { fs.closeSync(fd); }
  if (b.subarray(4, 8).toString() === 'ftyp') return 'mp4';
  if (b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'webm';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8,12).toString() === 'WEBP') return 'webp';
  return '';
}
async function download(url, file, kind, deadline) {
  diskGuard(path.dirname(file));
  const limit = kind === 'image' ? Math.min(maxBytes(), 10 * 1024 * 1024) : maxBytes();
  const signal = AbortSignal.timeout(Math.max(1, Math.min(45000, deadline - Date.now())));
  const res = await request(url, MEDIA_HOSTS, signal, kind === 'image' ? 'image/*,*/*;q=0.5' : 'video/*,application/octet-stream;q=0.9,*/*;q=0.5');
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (/text\/|json|xml|mpegurl|dash\+xml/.test(ct) || Number(res.headers.get('content-length')) > limit || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error('Invalid media response or file exceeds size limit');
  }
  let bytes = 0, lastCheck = 0;
  await pipeline(Readable.fromWeb(res.body), new Transform({transform(chunk, enc, cb) {
    bytes += chunk.length;
    try {
      if (bytes > limit) throw new Error('Media exceeds size limit');
      if (bytes - lastCheck >= 1024 * 1024) { diskGuard(path.dirname(file)); lastCheck = bytes; }
      cb(null, chunk);
    } catch(e) { cb(e); }
  }}), fs.createWriteStream(file, { flags: 'wx' }), {signal});
  const type = mediaType(file);
  if (bytes < (kind === 'image' ? 100 : 5000) || !(kind === 'image' ? ['jpg','png','webp'] : ['mp4','webm']).includes(type)) throw new Error('Invalid downloaded media');
  return type;
}
async function remux(input, output, deadline) {
  const ffmpeg = (await import('ffmpeg-static')).default;
  if (!ffmpeg) throw new Error('FFmpeg unavailable');
  diskGuard(path.dirname(output));
  await new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(25000, deadline - Date.now())));
    const child = spawn(ffmpeg, ['-nostdin','-y','-i',input,'-map','0:v:0','-map','0:a:0?','-c:v','copy','-c:a','aac','-movflags','+faststart','-fs',String(Math.floor(maxBytes())),output], {stdio:'ignore',signal,killSignal:'SIGKILL'});
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg failed')));
  });
  if (fs.statSync(output).size < 5000 || fs.statSync(output).size > maxBytes() || mediaType(output) !== 'mp4') throw new Error('Invalid remuxed video');
}
// Shared limiter across both commands, even when each module is separately loaded.
const LOCK = Symbol.for('bmedia.social.download.v1');
const lock = globalThis[LOCK] ||= { active: 0 };
function acquire() { if (lock.active >= 1) return false; lock.active++; return true; }
function release() { lock.active = Math.max(0, lock.active - 1); }
function newJob() {
  const root = path.join(process.cwd(), 'download_temp', 'bmedia-social');
  fs.mkdirSync(root, {recursive: true});
  diskGuard(root);
  // Clean only our own abandoned jobs, never another command's temp files.
  for (const item of fs.readdirSync(root, {withFileTypes:true})) {
    if (!item.isDirectory() || !/^job-[0-9a-f-]+-[A-Za-z0-9]{6}$/.test(item.name)) continue;
    const p = path.join(root,item.name);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 24*60*60*1000) fs.rmSync(p,{recursive:true,force:true}); } catch {}
  }
  return fs.mkdtempSync(path.join(root, 'job-' + randomUUID() + '-'));
}
function log(provider, error) {
  // No signed CDN URLs, tokens, or user message data in logs.
  const detail = clean(error?.message || error).replace(/https?:\/\/\S+/gi, '[url]');
  console.warn(`[BMEDIA ${PLATFORM}] ${provider}: ${detail}`);
}
async function tryMedia(result, dir, deadline) {
  if (result.images?.length) {
    const files = [];
    if (result.images.length > 20) throw new Error('Photo carousel exceeds 20 images');
    let total = 0;
    for (const [i, url] of result.images.entries()) {
      const file = path.join(dir, randomUUID());
      const type = await download(url, file, 'image', deadline);
      total += fs.statSync(file).size;
      if (total > maxBytes()) throw new Error('Photo carousel exceeds size limit');
      const renamed = `${file}.${type}`; fs.renameSync(file, renamed);
      files.push({file:renamed, type});
    }
    return {files, kind:'image', title:result.title};
  }
  for (const url of result.videos || []) {
    if (Date.now() >= deadline) break;
    const raw = path.join(dir, randomUUID());
    try {
      const type = await download(url, raw, 'video', deadline);
      const file = `${raw}.${type}`; fs.renameSync(raw,file);
      if (type === 'mp4') return {file, kind:'video', title:result.title};
      const mp4 = `${raw}.mp4`; await remux(file,mp4,deadline);
      return {file:mp4, kind:'video', title:result.title};
    } catch(e) { log('media candidate',e); try { fs.rmSync(raw,{force:true}); fs.rmSync(`${raw}.webm`,{force:true}); fs.rmSync(`${raw}.mp4`,{force:true}); } catch {} }
  }
  throw new Error('No downloadable media candidate');
}
async function execute(ctx) {
  const {sock,m,from,args,prefix='.'} = ctx;
  const reply = text => sock.sendMessage(from,{text},{quoted:m});
  const raw = pickUrl(args);
  if (!raw) return reply(USAGE(prefix));
  let source;
  try { source = urlFor(raw.replace(/^http:/i,'https:'), INPUT_HOSTS).href; }
  catch { return reply(USAGE(prefix)); }
  if (!acquire()) return reply('⏳ Processing... please wait and try again.');
  let dir;
  try {
    dir = newJob();
    await reply(PROCESSING);
    try { await sock.sendPresenceUpdate?.('composing',from); } catch {}
    const deadline = Date.now() + 110000;
    let media;
    for (const [name, provider] of providers(source,args)) {
      if (Date.now() >= deadline) break;
      try {
        const result = await provider(deadline);
        media = await tryMedia(result,dir,deadline);
        console.info(`[BMEDIA ${PLATFORM}] resolved via ${name}`);
        break;
      } catch(e) { log(name,e); }
    }
    if (!media) return reply('❌ Failed: No downloadable media found. Please try again later.');
    const caption = CAPTION(media.title);
    if (media.kind === 'image') {
      for (const {file,type} of media.files) await sock.sendMessage(from,{image:{url:file},mimetype:type==='jpg'?'image/jpeg':`image/${type}`,caption},{quoted:m});
    } else {
      try { await sock.sendMessage(from,{video:{url:media.file},mimetype:'video/mp4',caption},{quoted:m}); }
      catch(e) {
        log('direct send',e);
        const out = path.join(dir,randomUUID()+'.mp4');
        await remux(media.file,out,deadline);
        await sock.sendMessage(from,{video:{url:out},mimetype:'video/mp4',caption},{quoted:m});
      }
    }
  } catch(e) { log('command',e); return reply('❌ Failed: Unable to download media. Please try again later.'); }
  finally {
    try { await sock.sendPresenceUpdate?.('paused',from); } catch {}
    if (dir) try { fs.rmSync(dir,{recursive:true,force:true}); } catch {}
    release();
  }
}
const PLATFORM = 'TIKTOK';
const INPUT_HOSTS = ['tiktok.com'];
const MEDIA_HOSTS = ['tiktok.com','tiktokcdn.com','tiktokcdn-us.com','tiktokcdn-eu.com','tiktokv.com','tiktokv.us','byteoversea.com','ibytedtos.com','ibyteimg.com','byteimg.com','muscdn.com','tikwm.com','backend1.tioo.eu.org','ttwstatic.com'];
const USAGE = prefix => `Usage: ${prefix}tiktok <link>`;
const PROCESSING = '⏳ Processing... please wait.';
const CAPTION = title => `✅ video downloaded\n${clean(title)||'Untitled'}`;
function providers(source,args) {
  const btch = ['BTCH TikTok V2',async deadline => {
    const r = await jsonRequest(requestUrl('https://backend1.tioo.eu.org/api/downloader/ttdl',source),deadline);
    if (r.status !== true) throw new Error('Provider returned failure');
    return {videos:mediaUrls([r.video]),title:r.title};
  }];
  const tikwm = ['TikWM',async deadline => {
    const r = await jsonRequest(requestUrl('https://www.tikwm.com/api/',source,{hd:'1'}),deadline);
    if (r.code !== 0 || !r.data) throw new Error('Provider returned failure');
    const d=r.data;
    const photos = Array.isArray(d.images) && d.images.length;
    if (photos) {
      if(d.images.length>20) throw new Error('Photo carousel exceeds 20 images');
      const images=d.images.map(v=>mediaUrls([v],'https://www.tikwm.com/')[0]);
      if(images.some(v=>!v)) throw new Error('Unsupported image URL');
      return {images,title:d.title};
    }
    return {videos:mediaUrls([d.hdplay,d.play],'https://www.tikwm.com/'),title:d.title};
  }];
  // TikWM has explicit HD and carousel fields. Use it for photo posts or explicit HD.
  return (/\/photo\//.test(source) || (args||[]).some(x=>String(x).toLowerCase()==='hd')) ? [tikwm,btch] : [btch,tikwm];
}
export default {name:'tiktok',aliases:['ttdl','tt','tik'],category:'DOWNLOAD',description:'Download TikTok video or photos.',execute};
