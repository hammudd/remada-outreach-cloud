// Enkripsi antrean & hasil (AES-256-GCM). Isi repo cloud hanya berupa teks acak:
// alamat buyer dan isi email tidak terbaca tanpa kunci (config.json -> cloud.key / secret QUEUE_KEY).
const crypto = require('crypto');

function keyOf(b64) {
  const k = Buffer.from(String(b64 || ''), 'base64');
  if (k.length !== 32) throw new Error('Kunci antrean (QUEUE_KEY / cloud.key) harus 32 byte base64.');
  return k;
}

function seal(obj, b64) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(b64), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return `${JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') })}\n`;
}

function open(text, b64) {
  const j = JSON.parse(text);
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(b64), Buffer.from(j.iv, 'base64'));
  d.setAuthTag(Buffer.from(j.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(j.data, 'base64')), d.final()]).toString('utf8'));
}

function newKey() {
  return crypto.randomBytes(32).toString('base64');
}

module.exports = { seal, open, newKey };
