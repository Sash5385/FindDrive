// Фото в анкетах (інструктори, автошколи, відгуки) — стискаємо і, якщо є Firebase Storage,
// переносимо туди: у документі лишається коротке посилання замість base64 на 30–100 КБ.
// Так головна сторінка (список інструкторів) не розбухає з кожним новим інструктором.
const admin = require('firebase-admin');
const crypto = require('crypto');

let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.warn('photos: sharp недоступний —', e.message); }

const FIELDS = { instructors: ['photo', 'carPhoto'], schools: ['logo'], reviews: ['clientPhoto'] };
const DATA_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const OWN_RE = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/(public%2F[^?]+)\?/;

// Стискання: WebP 78 %, не більше 800×800, лише якщо вийшло помітно менше (інакше — як було)
async function slim(dataUrl) {
  const m = DATA_RE.exec(dataUrl || '');
  if (!m) return null;
  const orig = Buffer.from(m[2], 'base64');
  let buf = orig, type = m[1];
  if (sharp) {
    try {
      const out = await sharp(orig).rotate()
        .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78 }).toBuffer();
      if (out.length < orig.length * 0.85) { buf = out; type = 'image/webp'; }
    } catch (e) { console.warn('photos: не вдалося стиснути —', e.message); }
  }
  return { buf, type, shrunk: buf !== orig, origLen: orig.length };
}

// Чи є сховище (Storage вмикається в консолі Firebase). Перевіряємо не частіше ніж раз на 10 хв.
let _bucketOk = null, _bucketAt = 0;
async function bucketReady() {
  if (_bucketOk === true) return true;
  if (Date.now() - _bucketAt < 600000) return _bucketOk;
  _bucketAt = Date.now();
  try { [_bucketOk] = await admin.storage().bucket().exists(); } catch { _bucketOk = false; }
  return _bucketOk;
}

async function upload(col, id, field, { buf, type }) {
  const bucket = admin.storage().bucket();
  const ext = type.split('/')[1];
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const path = `public/${col}/${id}/${field}-${hash}.${ext}`;
  const token = crypto.randomUUID();
  await bucket.file(path).save(buf, {
    resumable: false, contentType: type,
    metadata: { cacheControl: 'public,max-age=31536000,immutable', metadata: { firebaseStorageDownloadTokens: token } },
  });
  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
}

async function dropOwn(url) {
  const m = OWN_RE.exec(url || '');
  if (!m) return;
  await admin.storage().bucket().file(decodeURIComponent(m[1])).delete().catch(() => {});
}

// Обробка одного документа. before — попередня версія (щоб прибрати замінені файли)
async function processDoc(col, id, after, before) {
  const upd = {};
  const canStore = await bucketReady();
  for (const f of FIELDS[col] || []) {
    const v = after?.[f];
    if (before && before[f] !== v) await dropOwn(before[f]);
    if (typeof v !== 'string' || !v.startsWith('data:')) continue;
    // уже стиснутий WebP без сховища — не чіпаємо (щоб не переписувати по колу)
    if (!canStore && v.startsWith('data:image/webp')) continue;
    const s = await slim(v);
    if (!s) continue;
    if (canStore) upd[f] = await upload(col, id, f, s);
    else if (s.shrunk) upd[f] = `data:${s.type};base64,${s.buf.toString('base64')}`;
  }
  if (Object.keys(upd).length) await admin.firestore().collection(col).doc(id).update(upd);
  return Object.keys(upd).length;
}

async function dropDocFiles(col, id) {
  if (!(await bucketReady())) return;
  await admin.storage().bucket().deleteFiles({ prefix: `public/${col}/${id}/` }).catch(() => {});
}

// Разовий/періодичний прохід по наявних документах (з cleanupBoardPosts)
async function sweepPhotos(limit = 40) {
  let n = 0;
  for (const col of Object.keys(FIELDS)) {
    const snap = await admin.firestore().collection(col).get();
    for (const d of snap.docs) {
      if (n >= limit) return n;
      const data = d.data();
      if (!FIELDS[col].some(f => typeof data[f] === 'string' && data[f].startsWith('data:'))) continue;
      try { if (await processDoc(col, d.id, data, null)) n++; } catch (e) { console.error('sweepPhotos', col, d.id, e.message); }
    }
  }
  return n;
}

module.exports = { FIELDS, slim, processDoc, dropDocFiles, sweepPhotos, _test: { DATA_RE, OWN_RE, setBucket: v => { _bucketOk = v; } } };
