import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'node:crypto';
import {
  downloadMediaMessage,
  normalizeMessageContent,
  prepareWAMessageMedia,
  proto
} from '@whiskeysockets/baileys';
import { editOrSend } from '../utils/reply.js';

const TMP_DIR = path.resolve('tmp/stickers');
fs.mkdirSync(TMP_DIR, { recursive: true });

// Angka 500 KB / 10 detik di dokumentasi WhatsApp adalah batas untuk STICKER PACK,
// bukan untuk sticker yang dikirim langsung di chat. Sticker kiriman (termasuk yang
// bersuara) bisa jauh lebih panjang/besar: terbukti ada audio sticker 25 detik dan
// file ~750 KB. Jadi limit di bawah ini target praktis, bukan aturan resmi, dan bisa
// diubah lewat env:
//   STICKER_MAX_VIDEO_SECONDS, STICKER_MAX_AUDIO_SECONDS,
//   STICKER_MAX_ANIMATED_KB, STICKER_MAX_STATIC_KB, STICKER_MAX_INPUT_MB
function envInt(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const MAX_VIDEO_SECONDS = envInt('STICKER_MAX_VIDEO_SECONDS', 30);
const MAX_AUDIO_SECONDS = envInt('STICKER_MAX_AUDIO_SECONDS', 30);
const MAX_ANIMATED_BYTES = envInt('STICKER_MAX_ANIMATED_KB', 1024) * 1024;
const MAX_STATIC_BYTES = envInt('STICKER_MAX_STATIC_KB', 100) * 1024;
const MAX_INPUT_BYTES = envInt('STICKER_MAX_INPUT_MB', 64) * 1024 * 1024;
// Batas waktu total kompresi; lewat dari ini pakai hasil terbaik yang sudah ada.
const ENCODE_BUDGET_MS = envInt('STICKER_ENCODE_BUDGET_SECONDS', 90) * 1000;

const SCALE_PAD =
  'scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,' +
  'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';

// Tangga kualitas: makin panjang video, makin rendah fps/quality yang dipakai
// supaya ukuran tetap terkendali dan waktu encode tidak meledak.
const VIDEO_LADDER = [
  { fps: 15, quality: 80 },
  { fps: 15, quality: 70 },
  { fps: 12, quality: 60 },
  { fps: 12, quality: 50 },
  { fps: 10, quality: 45 },
  { fps: 10, quality: 35 },
  { fps: 8, quality: 30 },
  { fps: 6, quality: 25 }
];

// Koreksi empiris: pada fps rendah tiap frame jadi lebih "mahal" (kompresi
// antar-frame berkurang), jadi perkiraan ukuran perlu dinaikkan.
function encodeFactor(fps) {
  if (fps >= 15) return 1.0;
  if (fps >= 12) return 1.15;
  if (fps >= 10) return 1.25;
  if (fps >= 8) return 1.5;
  return 1.7;
}

/**
 * Tebak rung tangga terbaik yang ukurannya kemungkinan masih di bawah cap,
 * supaya tidak perlu encode percobaan yang mahal untuk video panjang.
 * Kalibrasi: bytes ~ durasi x fps x quality x 0.095 KB.
 */
function pickStartRung(duration, capBytes) {
  const capKb = capBytes / 1024;
  for (let i = 0; i < VIDEO_LADDER.length; i++) {
    const { fps, quality } = VIDEO_LADDER[i];
    const estimate = duration * fps * quality * 0.095 * encodeFactor(fps) * 1.1;
    if (estimate <= capKb) return i;
  }
  return VIDEO_LADDER.length - 1;
}

const IMAGE_LADDER = [85, 75, 65, 55, 45];

function tmpPath(ext) {
  return path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`);
}

function runFfmpeg(args, { timeout = 30000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout, maxBuffer, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err) {
        const detail = Buffer.isBuffer(stderr) ? stderr.toString() : String(stderr || '');
        reject(new Error((detail || err.message).trim().split('\n').slice(-2).join(' ')));
      } else {
        resolve(stdout);
      }
    });
  });
}

/**
 * Baca durasi & keberadaan audio hanya dengan ffmpeg (tanpa ffprobe),
 * supaya tidak bergantung pada paket tambahan di server.
 */
function probe(filePath) {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-hide_banner', '-i', filePath], { timeout: 15000 }, (err, stdout, stderr) => {
      const out = String(stderr || stdout || '');
      const match = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const duration = match
        ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number.parseFloat(match[3])
        : null;
      resolve({
        duration: Number.isFinite(duration) && duration > 0 ? duration : null,
        hasAudio: /Stream #\d+:\d+.*: Audio:/.test(out)
      });
    });
  });
}

/** Decode ke PCM mono 8 kHz, rangkum jadi 64 bar (format waveform WhatsApp). */
async function computeWaveform(filePath) {
  const pcm = await runFfmpeg(
    ['-v', 'error', '-i', filePath, '-f', 's16le', '-ac', '1', '-ar', '8000',
      '-t', String(MAX_AUDIO_SECONDS), 'pipe:1'],
    { timeout: 20000, maxBuffer: 32 * 1024 * 1024 }
  );
  const total = Math.floor(pcm.length / 2);
  if (!total) return undefined;

  const bars = new Uint8Array(64);
  const block = Math.max(1, Math.floor(total / 64));
  let peak = 0;
  for (let i = 0; i < 64; i++) {
    let sum = 0;
    const start = i * block;
    for (let j = 0; j < block; j++) {
      const idx = (start + j) * 2;
      if (idx + 1 >= pcm.length) break;
      sum += Math.abs(pcm.readInt16LE(idx));
    }
    bars[i] = Math.round(sum / block);
    if (bars[i] > peak) peak = bars[i];
  }
  if (!peak) return bars;
  for (let i = 0; i < 64; i++) bars[i] = Math.min(100, Math.round((bars[i] / peak) * 100));
  return bars;
}

/**
 * Format audio untuk sound sticker.
 * Default mp4/AAC: paling kompatibel lintas client (Android, iOS, Web).
 * ogg/opus hanya untuk uji banding; sebagian client menolak memutarnya.
 */
const AUDIO_FORMATS = {
  mp4: {
    ext: '.m4a',
    mimetype: 'audio/mp4',
    args: ['-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-ac', '1', '-f', 'ipod'],
    ptt: undefined
  },
  ogg: {
    ext: '.ogg',
    mimetype: 'audio/ogg; codecs=opus',
    args: ['-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-application', 'voip'],
    ptt: true
  }
};

/**
 * Encode audio ke format sound sticker, dipotong maks `limit` detik.
 * Bila encoder format utama tidak tersedia di server, otomatis jatuh ke ogg/opus
 * supaya audio sticker tetap terkirim (bukan hilang total).
 */
async function toAudio(inputPath, limit = MAX_AUDIO_SECONDS, format = 'mp4') {
  const order = format === 'ogg' ? ['ogg'] : ['mp4', 'ogg'];
  let lastError;

  for (const name of order) {
    const spec = AUDIO_FORMATS[name];
    const outPath = tmpPath(spec.ext);
    try {
      await runFfmpeg([
        '-v', 'error', '-y',
        '-i', inputPath,
        '-vn', '-t', String(limit),
        ...spec.args,
        outPath
      ], { timeout: 45000 });
      return { path: outPath, format: name };
    } catch (err) {
      lastError = err;
      await fs.promises.unlink(outPath).catch(() => {});
    }
  }
  throw lastError;
}

/** Kartu 512x512: lingkaran gelap + waveform + durasi. */
async function renderSoundCard(audioPath, seconds) {
  const total = Math.max(1, Math.round(seconds));
  const rawLabel = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  // Titik dua harus di-escape untuk parser filter ffmpeg.
  const label = rawLabel.replace(':', '\\:');
  const wave = '[0:a]aformat=channel_layouts=mono,volume=4,' +
    'showwavespic=s=400x200:colors=0x25D366|0x25D366:split_channels=0[w]';
  const circle = "color=c=0x0b141a:s=512x512,format=rgba," +
    "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':" +
    "a='if(lte((X-256)*(X-256)+(Y-256)*(Y-256),236*236),255,0)'[card]";
  const plain = 'color=c=0x0b141a:s=512x512,format=rgba[card]';
  const merge = (card) =>
    `${wave};${card};[card][w]overlay=(W-w)/2:(H-h)/2:format=auto,format=rgba[v]`;
  const text = `[v]drawtext=text='${label}':fontcolor=white@0.8:fontsize=30:` +
    `x=(w-text_w)/2:y=400:shadowcolor=black@0.4:shadowx=1:shadowy=1[out]`;
  const plainOut = '[v]null[out]';

  const attempts = [
    `${merge(circle)};${text}`,          // ideal: waveform + lingkaran + durasi
    `${merge(circle)};${plainOut}`,      // tanpa font/label
    `[0:a]anullsink;${plain};[card]null[out]` // ffmpeg tanpa showwavespic/geq
  ];

  let lastError;
  for (const graph of attempts) {
    const outPath = tmpPath('.webp');
    try {
      await runFfmpeg([
        '-v', 'error', '-y', '-i', audioPath,
        '-filter_complex', graph, '-map', '[out]',
        '-frames:v', '1', '-c:v', 'libwebp', '-quality', '85', '-compression_level', '6',
        outPath
      ], { timeout: 30000 });
      return outPath;
    } catch (err) {
      lastError = err;
      await fs.promises.unlink(outPath).catch(() => {});
    }
  }
  throw lastError;
}

async function imageToSticker(inputPath) {
  let last = null;
  for (const quality of IMAGE_LADDER) {
    const outPath = tmpPath('.webp');
    await runFfmpeg([
      '-v', 'error', '-y', '-i', inputPath,
      '-vf', SCALE_PAD,
      '-c:v', 'libwebp', '-lossless', '0', '-quality', String(quality),
      '-compression_level', '6', '-preset', 'default',
      outPath
    ]);
    const size = fs.statSync(outPath).size;
    if (last) await fs.promises.unlink(last.path).catch(() => {});
    last = { path: outPath, size, quality };
    if (size <= MAX_STATIC_BYTES) break;
  }
  return last;
}

/**
 * Video -> stiker animasi. Mulai dari rung yang diperkirakan pas, lalu turun
 * bertahap sampai muat di bawah cap atau budget waktu habis.
 */
async function videoToSticker(inputPath, duration, limitSeconds = MAX_VIDEO_SECONDS) {
  const started = Date.now();
  let last = null;
  const startIndex = pickStartRung(duration, MAX_ANIMATED_BYTES);

  for (let i = startIndex; i < VIDEO_LADDER.length; i++) {
    const { fps, quality } = VIDEO_LADDER[i];
    const outPath = tmpPath('.webp');
    await runFfmpeg([
      '-v', 'error', '-y', '-i', inputPath,
      '-vf', `fps=${fps},${SCALE_PAD}`,
      '-t', String(limitSeconds),
      '-c:v', 'libwebp', '-lossless', '0', '-quality', String(quality),
      '-compression_level', '5', '-loop', '0', '-preset', 'default',
      '-an',
      outPath
    ], { timeout: 90000 });

    const size = fs.statSync(outPath).size;
    if (last) await fs.promises.unlink(last.path).catch(() => {});
    last = { path: outPath, size, fps, quality };
    if (size <= MAX_ANIMATED_BYTES) break;
    if (Date.now() - started > ENCODE_BUDGET_MS) break;
  }
  return last;
}

/** WebP animasi ditandai chunk 'ANIM' di dalam RIFF. */
function isAnimatedWebp(buffer) {
  return Buffer.isBuffer(buffer) && buffer.includes('ANIM');
}

function getTargetMediaMessage(msg) {
  const quotedInfo = msg.message?.extendedTextMessage?.contextInfo;
  if (quotedInfo?.quotedMessage) {
    const quoted = normalizeMessageContent(quotedInfo.quotedMessage);
    for (const type of ['image', 'video', 'audio']) {
      const content = quoted?.[`${type}Message`];
      if (content) {
        return {
          ...content,
          _type: type,
          _quoted: true,
          _key: quotedInfo.stanzaId,
          _participant: quotedInfo.participant,
          _remoteJid: quotedInfo.remoteJid || msg.key.remoteJid
        };
      }
    }
  }

  const direct = normalizeMessageContent(msg.message);
  for (const type of ['image', 'video', 'audio']) {
    const content = direct?.[`${type}Message`];
    if (content) return { ...content, _type: type };
  }
  return null;
}

function buildDownloadMessage(msg, target) {
  const baseMsg = {
    key: target._quoted
      ? {
          remoteJid: target._remoteJid || msg.key.remoteJid,
          fromMe: false,
          id: target._key,
          participant: target._participant
        }
      : msg.key,
    message: {}
  };
  baseMsg.message[`${target._type}Message`] = target;
  return baseMsg;
}

let protoPatched = false;

/**
 * Baileys 7.0.0-rc14 belum punya dua field ini:
 *   Message.audioStickerMessage = 134 (FutureProofMessage) -> key wire 1074
 *   StickerMessage.audioMessage = 26 (AudioMessage)        -> key wire 210
 * Patch dipasang sekali (idempoten). Versi asli snippet menumpuk wrapper
 * setiap pemanggilan sehingga payload membengkak tanpa batas.
 */
function patchProtoForAudioSticker() {
  if (protoPatched) return;
  const Message = proto.Message;

  const patch = (target, field, wireKey, schema) => {
    if (!target?.encode || target.encode.__audioStickerPatched) return;
    const original = target.encode;
    const patched = function (message, writer) {
      if (!message || !message[field]) return original(message, writer);
      return schema.encode(message[field], original(message, writer).uint32(wireKey).fork()).ldelim();
    };
    patched.__audioStickerPatched = true;
    target.encode = patched;
  };

  patch(Message, 'audioStickerMessage', (134 << 3) | 2, Message.FutureProofMessage);
  patch(Message.StickerMessage, 'audioMessage', (26 << 3) | 2, Message.AudioMessage);
  protoPatched = true;
}

async function relayStickerAudio(sock, jid, stickerPath, audio) {
  if (typeof sock.relayMessage !== 'function') {
    throw new Error('sock.relayMessage tidak tersedia');
  }
  patchProtoForAudioSticker();

  // Stiker animasi harus ditandai isAnimated, kalau tidak WA memutarnya
  // sebagai gambar diam (suara tetap ada tapi frame tidak bergerak).
  const animated = isAnimatedWebp(await fs.promises.readFile(stickerPath));
  const stickerMedia = await prepareWAMessageMedia(
    { sticker: { url: stickerPath }, mimetype: 'image/webp', isAnimated: animated },
    { upload: sock.waUploadToServer }
  );
  const stickerMessage = stickerMedia.stickerMessage;
  if (!stickerMessage) throw new Error('stickerMessage gagal dibuat');

  const spec = AUDIO_FORMATS[audio.format] || AUDIO_FORMATS.mp4;
  const audioPayload = {
    audio: { url: audio.path },
    mimetype: spec.mimetype,
    // Field AudioMessage.seconds bertipe uint32 -> wajib integer.
    seconds: Math.max(1, Math.round(Number(audio.seconds) || 1))
  };
  // ptt/waveform hanya untuk mode ogg (voice note style). Untuk mp4/AAC
  // keduanya sengaja tidak diisi, mengikuti implementasi yang terbukti jalan:
  // client menolak memutar audio sticker yang ditandai sebagai voice note.
  if (spec.ptt) {
    audioPayload.ptt = true;
    const waveform = audio.waveform || (await computeWaveform(audio.path));
    if (waveform) audioPayload.waveform = waveform;
  }

  const audioMedia = await prepareWAMessageMedia(
    audioPayload,
    { upload: sock.waUploadToServer }
  );
  stickerMessage.audioMessage = audioMedia.audioMessage;

  // Hanya wrapper 134 yang di-encode (sama seperti implementasi referensi).
  // stickerMessage ditaruh di prototype supaya relayMessage tetap
  // mengklasifikasikan stanza sebagai media/sticker.
  const shadow = { stickerMessage };
  const outer = Object.create(shadow);
  outer.audioStickerMessage = { message: shadow };
  outer.messageContextInfo = { messageSecret: randomBytes(32) };

  await sock.relayMessage(jid, outer, {});
}

export default {
  name: 'sticker',
  aliases: ['s'],
  description: 'Jadikan gambar/video/audio jadi sticker. Reply media dengan .sticker atau .s',
  type: 'main',
  visibility: 'global',
  async run({ sock, msg, args }) {
    const chatId = msg.key.remoteJid;

    if (args[0]?.toLowerCase() === 'help') {
      await sock.sendMessage(chatId, { react: { text: '⏳', key: msg.key } });
      const helpText = `🎨 *Command: .sticker* (alias: .s)
Fungsi: Convert gambar/video/audio jadi sticker WebP 512x512 (aspect ratio terjaga).

Cara pakai:
- \`.s\` (reply gambar) — sticker statis
- \`.s\` (reply video) — sticker animasi, otomatis dipotong maks ${MAX_VIDEO_SECONDS} detik
- \`.s audio\` (reply video) — sticker animasi + suara dari video
- \`.s\` (reply voice note/audio) — sticker bersuara (waveform + durasi)
- \`.s ogg\` — paksa format audio ogg/opus (untuk uji banding; default mp4/AAC)
- Support once-view media (view-once image/video)

Batas yang dipakai bot (bisa diubah lewat env):
- Video sticker: maks ${MAX_VIDEO_SECONDS} detik, target ${Math.round(MAX_ANIMATED_BYTES / 1024)} KB
- Audio sticker: maks ${MAX_AUDIO_SECONDS} detik, format mp4/AAC
- Sticker statis: target ${Math.round(MAX_STATIC_BYTES / 1024)} KB
- Video lebih panjang otomatis dipotong ke ${MAX_VIDEO_SECONDS} detik`;

      await sock.sendMessage(chatId, { text: helpText }, { quoted: msg });
      await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
      return;
    }

    const target = getTargetMediaMessage(msg);
    if (!target) {
      await editOrSend(sock, msg, 'Reply gambar/video/audio dengan .sticker atau .s');
      return;
    }

    const lowerArgs = args.map((arg) => String(arg).toLowerCase());
    const wantsAudio = lowerArgs.some((arg) =>
      ['audio', 'suara', 'voice', 'sound'].includes(arg)
    );
    // Default mp4/AAC (paling kompatibel). `ogg` untuk uji banding.
    const audioFormat = lowerArgs.includes('ogg') ? 'ogg' : 'mp4';

    if (wantsAudio && target._type === 'image') {
      await editOrSend(sock, msg,
        'Gambar tidak punya audio. Reply video dengan `.s audio`, atau reply voice note dengan `.s`.');
      return;
    }

    if (Number(target.fileLength) > MAX_INPUT_BYTES) {
      await editOrSend(sock, msg, 'Media terlalu besar (maks 64 MB).');
      return;
    }

    await sock.sendMessage(chatId, { react: { text: '⏳', key: msg.key } });

    const created = [];
    const cleanup = async () => {
      for (const file of created) await fs.promises.unlink(file).catch(() => {});
    };

    try {
      const buffer = await downloadMediaMessage(buildDownloadMessage(msg, target), 'buffer', {});
      const inputPath = tmpPath(
        target._type === 'video' ? '.mp4' : target._type === 'image' ? '.img' : '.audio'
      );
      await fs.promises.writeFile(inputPath, buffer);
      created.push(inputPath);

      if (target._type === 'audio') {
        const encoded = await toAudio(inputPath, MAX_AUDIO_SECONDS, audioFormat);
        created.push(encoded.path);
        const info = await probe(encoded.path);
        const seconds = info.duration || Number(target.seconds) || 0;
        const cardPath = await renderSoundCard(encoded.path, seconds);
        created.push(cardPath);

        try {
          await relayStickerAudio(sock, chatId, cardPath, {
            path: encoded.path,
            seconds,
            format: encoded.format
          });
        } catch (err) {
          // Kalau WA menolak pesan audio sticker, kirim kartunya saja
          // supaya user tetap dapat sesuatu dan tahu masalahnya.
          console.error('[sticker] audio sticker gagal, kirim kartu tanpa audio:', err.message);
          const card = fs.readFileSync(cardPath);
          await sock.sendMessage(chatId, { sticker: card }, { quoted: msg });
          await editOrSend(sock, msg,
            `⚠️ Audio sticker ditolak server (${err.message}). Kartu dikirim sebagai sticker biasa.`);
        }
        await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
        return;
      }

      if (target._type === 'video') {
        const info = await probe(inputPath);
        const sourceSeconds = info.duration || Number(target.seconds) || 0;
        const audioMode = wantsAudio && info.hasAudio;
        // Sticker bersuara: animasi & audio dibuat sama panjang (batas audio).
        const limitSeconds = audioMode ? MAX_AUDIO_SECONDS : MAX_VIDEO_SECONDS;
        const effectiveSeconds = Math.min(sourceSeconds || limitSeconds, limitSeconds);
        const sticker = await videoToSticker(inputPath, effectiveSeconds, limitSeconds);
        created.push(sticker.path);

        let audio = null;
        if (audioMode) {
          const encoded = await toAudio(inputPath, limitSeconds, audioFormat);
          created.push(encoded.path);
          const audioInfo = await probe(encoded.path);
          audio = {
            path: encoded.path,
            seconds: audioInfo.duration || MAX_VIDEO_SECONDS,
            format: encoded.format
          };
        }

        if (audio) {
          try {
            await relayStickerAudio(sock, chatId, sticker.path, audio);
          } catch (err) {
            console.error('[sticker] audio sticker gagal, fallback tanpa suara:', err.message);
            const fallbackBuffer = fs.readFileSync(sticker.path);
            await sock.sendMessage(chatId, { sticker: fallbackBuffer, isAnimated: isAnimatedWebp(fallbackBuffer) }, { quoted: msg });
            await editOrSend(sock, msg, '⚠️ Audio gagal dilampirkan, sticker dikirim tanpa suara.');
          }
        } else {
          const buffer = fs.readFileSync(sticker.path);
          await sock.sendMessage(chatId, { sticker: buffer, isAnimated: isAnimatedWebp(buffer) }, { quoted: msg });
        }

        if (sourceSeconds > limitSeconds) {
          const envName = audioMode ? 'STICKER_MAX_AUDIO_SECONDS' : 'STICKER_MAX_VIDEO_SECONDS';
          await editOrSend(sock, msg,
            `ℹ️ Video dipotong jadi ${limitSeconds} detik (batas bot, bisa diubah lewat ${envName}).`);
        }
        if (sticker.size > MAX_ANIMATED_BYTES) {
          await editOrSend(sock, msg,
            `ℹ️ Sticker masih ${Math.round(sticker.size / 1024)} KB setelah kompresi maksimal ` +
            `(target ${Math.round(MAX_ANIMATED_BYTES / 1024)} KB); WhatsApp bisa menolaknya.`);
        }
        await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
        return;
      }

      const sticker = await imageToSticker(inputPath);
      created.push(sticker.path);
      await sock.sendMessage(chatId, { sticker: fs.readFileSync(sticker.path) }, { quoted: msg });
      if (sticker.size > MAX_STATIC_BYTES) {
        await editOrSend(sock, msg,
          'ℹ️ Sticker statis masih di atas 100 KB setelah kompresi maksimal.');
      }
      await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
    } catch (err) {
      console.error('[sticker] Error:', err);
      await sock.sendMessage(chatId, { react: { text: '❌', key: msg.key } });
      await editOrSend(sock, msg, `Gagal buat sticker: ${err.message}`);
    } finally {
      await cleanup();
    }
  }
};
