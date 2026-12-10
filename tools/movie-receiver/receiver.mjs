import { createServer } from 'node:https';
import { randomUUID, X509Certificate } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { BlockList } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Bonjour } from 'bonjour-service';
import selfsigned from 'selfsigned';

const { values } = parseArgs({
  options: {
    output: { type: 'string', default: join(homedir(), 'Downloads') },
    name: { type: 'string', default: hostname() },
    debug: { type: 'boolean' }
  }
});
for (const tool of ['ffmpeg', 'ffprobe']) {
  if (spawnSync(tool, ['-version'], { stdio: 'ignore' }).status !== 0)
    throw new Error(tool + ' must be on PATH.');
}

const output = resolve(values.output);
await mkdir(output, { recursive: true });
const identity = await selfsigned.generate([{ name: 'commonName', value: 'Movies Receiver' }], { algorithm: 'sha256' });
const fingerprint = new X509Certificate(identity.cert).fingerprint256.replaceAll(':', '').toLowerCase();
const localNetworks = new BlockList();
for (const addresses of Object.values(networkInterfaces())) {
  for (const address of addresses) {
    if (!address.cidr) continue;
    const [ip, prefix] = address.cidr.split('/');
    localNetworks.addSubnet(ip, Number(prefix), address.family.toLowerCase());
  }
}
let accepting = false;
let child;
let active;
const jobs = new Map();

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJob(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

function networkUrl(value) {
  if (typeof value !== 'string') throw new Error('Missing media URL');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid media URL');
  return url.href;
}

function inputArgs(url, headers) {
  return ['-protocol_whitelist', 'http,https,tcp,tls,crypto', '-rw_timeout', '20000000',
    ...(headers ? ['-headers', headers] : []), '-i', networkUrl(url)];
}

function prepare(job) {
  if (typeof job.title !== 'string' || !job.title.trim()) throw new Error('Missing title');
  const headers = Object.entries(job.headers ?? {}).map(([name, value]) => {
    if (!/^[a-zA-Z0-9-]+$/.test(name) || typeof value !== 'string' || /[\r\n\0]/.test(value))
      throw new Error('Invalid request headers');
    return `${name}: ${value}\r\n`;
  }).join('');
  const media = inputArgs(job.url, headers);
  const args = ['-nostdin', '-loglevel', 'error', ...media];
  const subtitle = job.subtitle;
  if (subtitle?.url) args.push(...inputArgs(subtitle.url, headers));
  if (subtitle?.text != null && (typeof subtitle.text !== 'string' ||
    !['srt', 'vtt'].includes(subtitle.format) || subtitle.url)) throw new Error('Invalid subtitle');
  return { args, media };
}

function ffmpegFailure(stderr) {
  // FFmpeg can print signed URLs and request headers. Report only fixed messages.
  const status = stderr.match(/(?:HTTP error|Server returned) ([45][0-9]{2})/i)?.[1];
  if (status) return 'The media server returned HTTP ' + status + ' to the receiver.';
  if (/No space left on device/i.test(stderr)) return 'The receiver drive is full.';
  if (/Permission denied/i.test(stderr)) return 'Permission denied while opening media or writing the output.';
  if (/timed out|Connection refused|Could not resolve|Network is unreachable/i.test(stderr))
    return 'The receiver could not reach the media server.';
  const missing = stderr.match(/Stream map ['"]([01]:(?:[vas]:)?[0-9]+)['"] matches no streams/i)?.[1];
  if (missing?.startsWith('1:')) return 'The selected external subtitle contains no subtitle track.';
  if (missing) return 'FFmpeg could not find input track ' + missing + '.';
  if (/text to text or bitmap to bitmap|subtitle encoding/i.test(stderr))
    return 'FFmpeg cannot convert the selected subtitle to SRT. Try another subtitle.';
  const codec = stderr.match(/(?:codec|Codec) ([a-z0-9_]+) (?:is )?not supported/i)?.[1];
  if (codec) return 'MKV does not support the ' + codec + ' codec on this FFmpeg build.';
  if (/cannot be used for output|not supported in container/i.test(stderr))
    return 'FFmpeg rejected a selected codec in the MKV container.';
  if (/Invalid data found|Error opening input/i.test(stderr))
    return 'FFmpeg could not open or read the video or subtitle input.';
  return 'FFmpeg could not finish the export.';
}

function runFfmpeg(command) {
  return new Promise((done, fail) => {
    child = spawn('ffmpeg', command, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16_384); });
    child.once('error', () => fail(new Error('The receiver could not start FFmpeg.')));
    child.once('close', (status, signal) => {
      if (status === 0) return done();
      if (values.debug) {
        const safe = stderr
          .replace(/https?:\/\/[^\s'"<>]+/gi, '[stream URL]')
          .replace(/(?:authorization|cookie|referer):[^\r\n]*/gi, '[request header]');
        console.error(`FFmpeg exit: ${status ?? signal}\n${safe.trim() || '(no stderr)'}`);
      }
      const error = new Error(signal ? `FFmpeg stopped with ${signal}.` : ffmpegFailure(stderr));
      error.retryHls = /not in allowed_segment_extensions|not in allowed_extensions|detected format .* mismatches/i.test(stderr);
      fail(error);
    });
  });
}

const hlsOptions = ['-f', 'hls', '-allowed_extensions', 'ALL',
  '-allowed_segment_extensions', 'ALL', '-extension_picky', '0'];

async function save(job, { args, media }, state, retryHls = false) {
  args = [...args];
  if (retryHls) {
    args.splice(3, 0, ...hlsOptions);
    media = [...hlsOptions, ...media];
  }
  const base = job.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100) || 'Movie';
  const folder = await mkdtemp(join(output, 'Movie - '));
  try {
    if (stopping) throw new Error('Receiver stopped');
    const subtitle = job.subtitle;
    if (subtitle?.text != null) {
      const sidecar = join(folder, 'subtitle.' + subtitle.format);
      await writeFile(sidecar, subtitle.text);
      args.push('-i', sidecar);
    }
    if (stopping) throw new Error('Receiver stopped');
    const height = Number.isInteger(job.height) ? job.height : 0;
    // FFmpeg HLS variant bitrate and Media3 track bitrate need not match. Probe
    // by height and fall back to FFmpeg's first video stream when unavailable.
    let videoMap = '0:v:0';
    let embedded;
    if (height > 0 || subtitle?.index != null) {
      const probe = child = spawn('ffprobe', ['-v', 'error', ...media, '-show_entries', 'stream=index,codec_type,codec_name,height:stream_tags=language', '-of', 'json'],
        { stdio: ['ignore', 'pipe', 'ignore'] });
      let data = '';
      probe.stdout.on('data', chunk => { if (data.length < 1_000_000) data += chunk; });
      await new Promise(resolve => { probe.once('error', resolve); probe.once('close', resolve); });
      if (stopping) throw new Error('Receiver stopped');
      try {
        const streams = JSON.parse(data).streams;
        const match = streams.find(stream => stream.codec_type === 'video' && stream.height === height);
        if (subtitle?.index != null) {
          const tracks = streams.filter(stream => stream.codec_type === 'subtitle');
          const normalize = code => ({ eng: 'en', fra: 'fr', fre: 'fr' }[code] ?? code);
          const language = normalize(subtitle.language);
          const matching = language ? tracks.filter(track => normalize(track.tags?.language) === language) : [];
          const indexed = tracks[subtitle.index];
          if (indexed && (!language || !indexed.tags?.language ||
              normalize(indexed.tags.language) === language)) embedded = indexed;
          else if (matching.length === 1) embedded = matching[0];
        }
        if (match) videoMap = `0:${match.index}`;
      } catch { /* First video stream remains the fallback. */ }
    }
    args.push('-map', videoMap, '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy');
    if (subtitle?.text != null || subtitle?.url) {
      args.push('-map', '1:s:0', '-c:s', 'srt');
    } else if (subtitle?.index != null) {
      if (!embedded) throw new Error('The receiver could not identify the selected subtitle track. Try an online subtitle or another source.');
      const codec = ['mov_text', 'text', 'eia_608'].includes(embedded.codec_name) ? 'srt' : 'copy';
      args.push('-map', `0:${embedded.index}`, '-c:s', codec);
    }
    if (subtitle && /^[a-z]{2,3}$/i.test(subtitle.language ?? ''))
      args.push('-metadata:s:s:0', `language=${subtitle.language}`);
    const temporary = join(folder, 'download.part.mkv');
    if (values.debug) args[2] = 'warning';
    const staging = await mkdtemp(join(folder, 'media-'));
    console.log('Downloading media to local parts…');
    await runFfmpeg([...args, '-f', 'segment', '-segment_format', 'matroska',
      '-segment_time', '120', '-reset_timestamps', '1', '-segment_list_type', 'ffconcat',
      '-segment_list', join(staging, 'parts.ffconcat'), join(staging, 'part-%06d.mkv')]);
    if (stopping) throw new Error('Receiver stopped');
    console.log('Download complete. Assembling MKV…');
    await runFfmpeg(['-nostdin', '-loglevel', values.debug ? 'warning' : 'error',
      '-f', 'concat', '-safe', '1', '-i', join(staging, 'parts.ffconcat'),
      '-map', '0', '-c', 'copy', temporary]);
    await rm(staging, { recursive: true });
    await rename(temporary, join(folder, base + '.mkv'));
    if (subtitle?.text != null) await rm(join(folder, 'subtitle.' + subtitle.format));
    state.status = 'complete';
    console.log(`Saved ${join(folder, base + '.mkv')}`);
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    if (error.retryHls && !retryHls && !stopping) {
      console.log('Retrying HLS with nonstandard segment filenames.');
      return save(job, prepare(job), state, true);
    }
    throw error;
  }
}

const server = createServer({ key: identity.private, cert: identity.cert }, async (req, res) => {
  const peer = req.socket.remoteAddress?.split('%')[0];
  const family = req.socket.remoteFamily?.toLowerCase();
  if (!peer || !family || !localNetworks.check(peer, family))
    return reply(res, 403, { error: 'Connect from the same local network' });
  if (req.method === 'GET' && req.url?.startsWith('/jobs/')) {
    const state = jobs.get(req.url.slice(6));
    return reply(res, state ? 200 : 404, state ?? { error: 'Job not found' });
  }
  if (req.method !== 'POST' || req.url !== '/jobs') return reply(res, 404, { error: 'Unknown endpoint' });
  if (accepting || active) return reply(res, 409, { error: 'Receiver is busy' });
  accepting = true;
  try {
    const job = await readJob(req);
    const args = prepare(job);
    const id = randomUUID();
    const state = { status: 'saving' };
    jobs.set(id, state);
    if (jobs.size > 100) jobs.delete(jobs.keys().next().value);
    active = save(job, args, state).catch(error => {
      state.status = 'failed';
      console.error('Download failed. ' + (error.code ? 'Check the receiver output folder.' : error.message));
    }).finally(() => { active = undefined; child = undefined; });
    reply(res, 202, { id });
  } catch {
    reply(res, 400, { error: 'Invalid download request' });
  } finally {
    accepting = false;
  }
});
server.requestTimeout = 30_000;
server.setTimeout(30_000, socket => socket.destroy());
await new Promise((done, fail) => { server.once('error', fail); server.listen(0, done); });
const bonjour = new Bonjour();
const service = bonjour.publish({ name: values.name, type: 'movies-save', port: server.address().port,
  txt: { fingerprint } });
console.log(`Receiver: ${values.name}\nFolder: ${output}`);
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  service.stop(() => bonjour.destroy());
  child?.kill();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
