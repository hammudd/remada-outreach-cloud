#!/usr/bin/env node
// Pengirim malam di GitHub Actions. Dijalankan tiap 15 menit di jam malam WIB.
// Setiap putaran mengirim PALING BANYAK SATU email, dan hanya kalau email terakhir sudah lewat
// minGapMinutes. Jadi walaupun antrean berisi 15 email, tidak pernah terkirim berbarengan.
//
// File di repo:
//   queue.enc   -> ditulis laptop: daftar email yang sudah lu setujui beserta jam kirimnya
//   results.enc -> ditulis di sini: apa yang sudah terkirim / ditahan / kedaluwarsa / gagal
//
// node worker.js --due   cek cepat tanpa dependensi: ada yang perlu dikerjakan? (untuk menghemat menit Actions)
// node worker.js         kerjakan satu putaran
//
// Mode uji (CLOUD_DRY=1): tanpa git, tanpa SMTP/IMAP. Email ditulis ke ./outbox, balasan palsu dari ./fake-inbox.json.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const box = require('./box');

const DIR = process.env.CLOUD_DIR || process.cwd();
const DRY = process.env.CLOUD_DRY === '1';
const KEY = process.env.QUEUE_KEY;
const QUEUE = path.join(DIR, 'queue.enc');
const RESULTS = path.join(DIR, 'results.enc');
const CLAIM_STALE_MIN = 20;
const KEEP_DAYS = 4;

const nowDate = () => (process.env.REMADA_NOW ? new Date(process.env.REMADA_NOW) : new Date());
const minutes = (a, b) => (a.getTime() - b.getTime()) / 60000;
const log = (m) => console.log(`[${nowDate().toISOString()}] ${m}`);

function readQueue() {
  if (!fs.existsSync(QUEUE)) return { items: [], minGapMinutes: 10, lateMinutes: 15 };
  return box.open(fs.readFileSync(QUEUE, 'utf8'), KEY);
}

function readResults() {
  if (!fs.existsSync(RESULTS)) return { results: {} };
  return box.open(fs.readFileSync(RESULTS, 'utf8'), KEY);
}

function git(args) {
  return execFileSync('git', args, { cwd: DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Simpan results.enc dan dorong ke GitHub. Gagal push = lempar error (klaim kirim belum sah).
function save(res, why) {
  res.updatedAt = nowDate().toISOString();
  fs.writeFileSync(RESULTS, box.seal(res, KEY));
  if (DRY) return;
  git(['add', 'results.enc']);
  try {
    git(['commit', '-m', why]);
  } catch {
    return; // tidak ada perubahan
  }
  for (let i = 1; ; i++) {
    try {
      git(['push']);
      return;
    } catch (e) {
      if (i >= 4) throw new Error(`git push gagal: ${String(e.stderr || e.message).slice(0, 200)}`);
      // laptop baru saja memperbarui queue.enc: ambil dulu, lalu coba lagi
      git(['pull', '--rebase']);
    }
  }
}

function pending(q, res) {
  return q.items.filter((x) => !res.results[x.id]);
}

function lastActivity(res) {
  let last = null;
  for (const r of Object.values(res.results)) {
    const t = r.status === 'sent' ? r.sentAt : r.status === 'sending' ? r.at : null;
    if (t && (!last || t > last)) last = t;
  }
  return last ? new Date(last) : null;
}

function isDue(q, res, now) {
  if (Object.values(res.results).some((r) => r.status === 'sending')) return true;
  return pending(q, res).some((x) => new Date(x.sendAt) <= now);
}

// ---------- surat ----------

function senderOf(item) {
  const pass = process.env[item.sender.passEnv || 'SMTP_PASS'];
  if (!pass && !DRY) throw new Error(`secret ${item.sender.passEnv || 'SMTP_PASS'} belum diisi di GitHub`);
  return { ...item.sender, pass };
}

async function buildRaw(item, now) {
  const MailComposer = require('nodemailer/lib/mail-composer');
  const msg = {
    from: { name: item.sender.name, address: item.sender.email },
    to: item.toName ? { name: item.toName, address: item.to } : item.to,
    subject: item.subject,
    text: item.text,
    // Email berfoto (FU balasan): versi HTML + foto inline. Email biasa tetap teks polos.
    ...(item.html ? { html: item.html } : {}),
    ...(item.attachments && item.attachments.length
      ? { attachments: item.attachments.map((a) => ({ filename: a.filename, cid: a.cid, contentType: a.contentType, content: a.content, encoding: 'base64' })) }
      : {}),
    messageId: item.messageId,
    inReplyTo: item.inReplyTo || undefined,
    references: item.references && item.references.length ? item.references : undefined,
    date: now,
  };
  return new Promise((resolve, reject) => new MailComposer(msg).compile().build((e, b) => (e ? reject(e) : resolve(b))));
}

function imap(s) {
  const { ImapFlow } = require('imapflow');
  return new ImapFlow({ host: s.imap.host, port: s.imap.port, secure: s.imap.secure, auth: { user: s.email, pass: s.pass }, logger: false });
}

async function withImap(s, fn) {
  const c = imap(s);
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.logout().catch(() => {});
  }
}

async function sentFolder(c) {
  const boxes = await c.list();
  const b = boxes.find((x) => x.specialUse === '\\Sent') || boxes.find((x) => /(^|[./])sent( (items|messages))?$/i.test(x.path));
  return b && b.path;
}

// Sudah ada di folder Sent? (dipakai kalau putaran sebelumnya mati di tengah pengiriman)
async function inSent(item) {
  if (DRY) return fs.existsSync(path.join(DIR, 'outbox', `${safe(item.id)}.eml`));
  const s = senderOf(item);
  return withImap(s, async (c) => {
    const p = await sentFolder(c);
    if (!p) return false;
    const lock = await c.getMailboxLock(p);
    try {
      const hits = await c.search({ header: { 'message-id': item.messageId } });
      return Array.isArray(hits) && hits.length > 0;
    } finally {
      lock.release();
    }
  });
}

// Ada email masuk dari penerima sejak email pertama? Kalau ya, follow-up ditahan.
async function hasReply(item) {
  if (!item.replyCheckSince) return false;
  if (DRY) {
    const f = path.join(DIR, 'fake-inbox.json');
    const list = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : [];
    return list.some((m) => m.from.toLowerCase() === item.to.toLowerCase() && m.at >= item.replyCheckSince);
  }
  const s = senderOf(item);
  return withImap(s, async (c) => {
    const lock = await c.getMailboxLock('INBOX');
    try {
      const since = new Date(item.replyCheckSince);
      const hits = await c.search({ from: item.to, since }, { uid: true });
      if (!Array.isArray(hits) || !hits.length) return false;
      // SINCE di IMAP hanya per tanggal: cek jam persisnya, supaya email buyer sebelum balasan lu di hari yang sama tidak dihitung.
      for await (const m of c.fetch(hits.join(','), { uid: true, internalDate: true, envelope: true }, { uid: true })) {
        const t = m.internalDate || m.envelope?.date;
        if (!t || new Date(t) > since) return true;
      }
      return false;
    } finally {
      lock.release();
    }
  });
}

const safe = (s) => String(s).replace(/[^a-z0-9@._-]/gi, '_');

async function deliver(item, now) {
  const raw = await buildRaw(item, now);
  if (DRY) {
    fs.mkdirSync(path.join(DIR, 'outbox'), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'outbox', `${safe(item.id)}.eml`), raw);
    return;
  }
  const s = senderOf(item);
  const nodemailer = require('nodemailer');
  const t = nodemailer.createTransport({ host: s.smtp.host, port: s.smtp.port, secure: s.smtp.secure, auth: { user: s.email, pass: s.pass } });
  await t.sendMail({ envelope: { from: s.email, to: [item.to] }, raw });
  try {
    await withImap(s, async (c) => {
      const p = await sentFolder(c);
      if (p) await c.append(p, raw, ['\\Seen']);
    });
  } catch (e) {
    log(`Terkirim, tapi salinan ke folder Sent gagal: ${e.message}`);
  }
}

// ---------- satu putaran ----------

async function round() {
  const now = nowDate();
  const q = readQueue();
  const res = readResults();
  const byId = new Map(q.items.map((x) => [x.id, x]));
  const gap = q.minGapMinutes || 10;
  const late = q.lateMinutes || 15;
  let changed = false;

  // 1. Putaran sebelumnya mati sesudah klaim: cek folder Sent, jangan pernah kirim ulang tanpa bukti.
  for (const [id, r] of Object.entries(res.results)) {
    if (r.status !== 'sending') continue;
    const item = byId.get(id) || r.item;
    let found = false;
    try {
      found = item ? await inSent(item) : false;
    } catch (e) {
      log(`Cek folder Sent gagal: ${e.message}`);
      if (minutes(now, new Date(r.at)) < CLAIM_STALE_MIN) return save(res, 'cek klaim tertunda');
    }
    if (found) res.results[id] = { status: 'sent', messageId: item.messageId, sentAt: r.at, note: 'ditemukan di folder Sent' };
    else if (minutes(now, new Date(r.at)) >= CLAIM_STALE_MIN) res.results[id] = { status: 'unknown', at: r.at };
    else continue;
    changed = true;
  }

  // 2. Lewat jendela kirim (laptop/Actions telat, atau dijeda): jangan dikirim kesiangan, kembalikan ke laptop.
  for (const x of pending(q, res)) {
    if (minutes(now, new Date(x.windowEnd)) > late) {
      res.results[x.id] = { status: 'expired', at: now.toISOString() };
      changed = true;
    }
  }

  // 3. Bersihkan hasil lama yang sudah tidak ada di antrean.
  for (const [id, r] of Object.entries(res.results)) {
    const t = r.sentAt || r.at;
    if (!byId.has(id) && t && minutes(now, new Date(t)) > KEEP_DAYS * 1440) {
      delete res.results[id];
      changed = true;
    }
  }

  // 4. Jeda antar email: kalau email terakhir belum lewat `gap` menit, tunggu putaran berikutnya.
  const last = lastActivity(res);
  const due = pending(q, res)
    .filter((x) => new Date(x.sendAt) <= now)
    .sort((a, b) => a.sendAt.localeCompare(b.sendAt));
  if (!due.length || (last && minutes(now, last) < gap)) {
    if (due.length) log(`Ada ${due.length} jatuh tempo, menunggu jeda ${gap} menit dari email terakhir.`);
    if (changed) save(res, 'perbarui hasil');
    return;
  }

  const item = due[0];

  // 5. Follow-up: ditahan kalau penerima sudah mengirim email sejak email pertama.
  if (item.replyCheckSince) {
    let replied = false;
    try {
      replied = await hasReply(item);
    } catch (e) {
      log(`Cek balasan gagal, ditunda: ${e.message}`);
      if (changed) save(res, 'perbarui hasil');
      return;
    }
    if (replied) {
      res.results[item.id] = { status: 'held', at: now.toISOString() };
      log(`${item.label}: ditahan, ada email masuk dari penerima.`);
      return save(res, 'tahan: penerima sudah membalas');
    }
  }

  // 6. Klaim dulu (dan pastikan tersimpan di GitHub), baru kirim. Kalau mati di tengah, langkah 1 yang membereskan.
  res.results[item.id] = { status: 'sending', at: now.toISOString(), item: { id: item.id, messageId: item.messageId, sender: item.sender } };
  save(res, `klaim ${item.id}`);

  try {
    await deliver(item, now);
    res.results[item.id] = { status: 'sent', messageId: item.messageId, sentAt: now.toISOString() };
    log(`Terkirim: ${item.label}`);
  } catch (e) {
    res.results[item.id] = { status: 'failed', at: now.toISOString(), code: String(e.responseCode || ''), error: String(e.message).slice(0, 300) };
    log(`Gagal: ${item.label}: ${e.message}`);
  }
  save(res, `hasil ${item.id}`);
}

async function main() {
  if (!KEY) throw new Error('secret QUEUE_KEY belum diisi di GitHub');
  if (process.argv[2] === '--check') {
    // Uji sambungan dari server GitHub: login SMTP & IMAP Hostinger + izin push. Tidak mengirim email apa pun.
    const s = senderOf({ sender: { email: process.env.CHECK_EMAIL, smtp: { host: 'smtp.hostinger.com', port: 465, secure: true }, imap: { host: 'imap.hostinger.com', port: 993, secure: true } } });
    const nodemailer = require('nodemailer');
    await nodemailer.createTransport({ host: s.smtp.host, port: s.smtp.port, secure: true, auth: { user: s.email, pass: s.pass } }).verify();
    log('Login SMTP Hostinger berhasil (tidak ada email dikirim).');
    await withImap(s, async (c) => log(`Login IMAP berhasil, folder Sent: ${await sentFolder(c)}`));
    git(['push', '--dry-run']);
    log('Izin push ke repo: OK.');
    return;
  }
  if (process.argv[2] === '--due') {
    const q = readQueue();
    const res = readResults();
    const yes = isDue(q, res, nowDate()) || pending(q, res).some((x) => minutes(nowDate(), new Date(x.windowEnd)) > (q.lateMinutes || 15));
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `due=${yes ? 'yes' : 'no'}\n`);
    console.log(yes ? 'Ada yang perlu dikerjakan.' : 'Tidak ada yang jatuh tempo.');
    return;
  }
  await round();
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
