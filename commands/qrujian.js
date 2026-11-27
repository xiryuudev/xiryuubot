import axios from 'axios';
import QRCode from 'qrcode';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getValidSession } from '../utils/raisingAuth.js';
import { senderNumber } from '../utils/sender.js';
import { editOrSend } from '../utils/reply.js';
import config from '../config.js';

const BASE_URL = config.RAISING_BASE_URL;
const UA = config.UA;

const cleanText = (html) =>
  String(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

const parseCells = (rowHtml) => {
  const cells = [];
  const re = /<td([^>]*)>([\s\S]*?)<\/td>/gi;
  let m;
  while ((m = re.exec(rowHtml))) cells.push(cleanText(m[2]));
  return cells;
};

const attr = (html, name) => {
  const m = html.match(new RegExp(`data-${name}="([^"]*)"`, 'i'));
  return m ? m[1] : null;
};

export default {
  name: 'qrujian',
  description: 'Ambil QR presensi ujian yang sedang berlangsung dari RAISING (contoh: .qrujian, .qrujian uas)',
  type: 'main',
  visibility: 'mahasiswa',
  async run({ sock, msg, args, prefix }) {
    const tipe = args[0] && args[0].toLowerCase() === 'uas' ? 'UAS' : 'UTS';
    await sock.sendMessage(msg.key.remoteJid, { react: { text: '⏳', key: msg.key } });

    try {
      const sender = senderNumber(msg);
      const user = await getValidSession(sender);

      const { data } = await axios.post(
        `${BASE_URL}/${user.sessionHash}/api/cetak/cetak_jadwal_uas_mhs`,
        `nim_mhs=${encodeURIComponent(user.nim)}&tahun_akademik=2026&semester_akademik=1&tipe_ujian=${tipe}`,
        {
          headers: {
            Cookie: user.cookie,
            'User-Agent': UA,
            'X-Requested-With': 'XMLHttpRequest',
            'Content-Type': 'application/x-www-form-urlencoded',
            Referer: `${BASE_URL}/${user.sessionHash}/dashboard/ujian/${tipe.toLowerCase()}`
          }
        }
      );

      if (data.status !== 'success') throw new Error(data.pesan || 'Gagal ambil jadwal ujian');

      const rowsHtml = data.kartu_ujian_default || '';
      const active = [];
      const re = /<tr([^>]*)>([\s\S]*?)<\/tr>/gi;
      let m;
      while ((m = re.exec(rowsHtml))) {
        if (!/id="show_barcode"/i.test(m[2])) continue;
        const cells = parseCells(m[2]);
        if (cells.length < 8) continue;
        const nimmhs = attr(m[2], 'nimmhs');
        const idujian = attr(m[2], 'idujian');
        const thn = attr(m[2], 'thn');
        const semester = attr(m[2], 'semester');
        const tagihan = attr(m[2], 'tagihan');
        if (!nimmhs || !idujian) continue;
        active.push({
          kode: cells[1] || '-',
          matkul: cells[2] || '-',
          sks: cells[3] || '-',
          kelas: cells[4] || '-',
          tanggal: cells[6] || '-',
          kehadiran: cells[7] || '-',
          nimmhs,
          idujian,
          thn,
          semester,
          tagihan
        });
      }

      if (!active.length) {
        await editOrSend(sock, msg, `Tidak ada ujian ${tipe} yang sedang berlangsung (belum ada ujian dengan tombol Show Barcode).`);
        await sock.sendMessage(msg.key.remoteJid, { react: { text: '✅', key: msg.key } });
        return;
      }

      const tmpDir = os.tmpdir();
      for (const u of active) {
        const qrText = `${u.nimmhs}_${u.idujian}_${u.thn}_${u.semester}_${u.tagihan}`;
        const pngDataURL = await QRCode.toDataURL(qrText, {
          type: 'image/png',
          margin: 4,
          width: 560,
          color: { dark: '#5868bf', light: '#ffffff' }
        });
        const buffer = Buffer.from(pngDataURL.split(',')[1], 'base64');
        const filePath = path.join(tmpDir, `qrujian_${u.idujian}_${Date.now()}.png`);
        fs.writeFileSync(filePath, buffer);

        const caption = `📱 *QR Presensi Ujian ${tipe}*\n\n- Mata Kuliah: ${u.matkul} (${u.kode})\n- SKS: ${u.sks} | Kelas: ${u.kelas}\n- Tanggal: ${u.tanggal}\n- Kehadiran: ${u.kehadiran}\n- Tagihan: ${u.tagihan}\n\nTunjukkan QR ini ke petugas panitia untuk presensi ujian.`;

        await sock.sendMessage(msg.key.remoteJid, { image: { url: filePath }, caption }, { quoted: msg });
        try { fs.unlinkSync(filePath); } catch { }
      }

      await sock.sendMessage(msg.key.remoteJid, { react: { text: '✅', key: msg.key } });
    } catch (err) {
      await sock.sendMessage(msg.key.remoteJid, { react: { text: '❌', key: msg.key } });
      await editOrSend(sock, msg, `Gagal ambil QR ujian: ${err.message}`);
    }
  }
};
