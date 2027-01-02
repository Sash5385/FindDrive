const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
// v1-неймспейс — лише для icsFeed: v1 HTTPS-функції отримують передбачуваний URL
// (https://REGION-PROJECT.cloudfunctions.net/NAME), тоді як v2 — непередбачуваний Cloud Run URL
// з хешем, який неможливо зашити в код клієнта заздалегідь.
const functionsV1 = require('firebase-functions/v1');
const admin = require('firebase-admin');
// Міст FindDrive ⇄ ID4Drive (синхронізація слотів і броней)
const id4Bridge = require('./id4Bridge');
// Фото анкет: стискання + перенос у Storage (див. photos.js)
const photos = require('./photos');

admin.initializeApp();

exports.id4SlotsSync    = id4Bridge.id4SlotsSync;
exports.id4BookingEvent = id4Bridge.id4BookingEvent;
exports.id4BridgeSweep  = id4Bridge.id4BridgeSweep;
exports.cancelBooking   = id4Bridge.cancelBooking;

// data — об'єкт, який SW передає в notificationclick → відкриває потрібну панель
// link — куди веде клік по сповіщенню (за замовчуванням головна, для адмін-пушів — admin.html)
async function sendPush(uid, title, body, data = {}, link = 'https://finddrive.in.ua/') {
  if (!uid) return;
  // FCM data values must be strings
  const strData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]));
  try {
    const snap = await admin.firestore().collection('users').doc(uid).get();
    const token = snap.data()?.fcmToken;
    if (!token) return;
    await admin.messaging().send({
      token,
      notification: { title, body },
      data: strData,
      webpush: {
        notification: {
          icon:  'https://finddrive.in.ua/favicon.png',
          badge: 'https://finddrive.in.ua/favicon.png',
        },
        fcmOptions: { link }
      }
    });
  } catch (e) {
    console.error('sendPush error:', uid, e.message);
  }
}

// Повертає userId інструктора по його Firestore doc ID
async function getInstrUserId(instrId) {
  if (!instrId) return null;
  const snap = await admin.firestore().collection('instructors').doc(instrId).get();
  return snap.data()?.userId || null;
}

const ADMIN_EMAIL = 'sash5385@gmail.com';

// Повертає uid адміна по email (шукаємо в users, бо саме там зберігається fcmToken)
// uid адміна — з Firebase Auth, а не з users/{uid}.email: свій users-документ кожен пише сам,
// і хтось міг вписати туди email адміна й отримувати адмінські пуші (анкети з телефонами)
async function getAdminUid() {
  try { return (await admin.auth().getUserByEmail(ADMIN_EMAIL)).uid; } catch { return null; }
}

// Firestore-тригери гарантують доставку "щонайменше один раз" — той самий event.id
// іноді прилітає повторно, тому без цієї перевірки один запис міг слати кілька пушів.
// create() падає з ALREADY_EXISTS, якщо подія вже оброблена — саме так ловимо дублікат.
async function claimEventOnce(eventId) {
  try {
    await admin.firestore().collection('_processedEvents').doc(eventId).create({
      ts: admin.firestore.FieldValue.serverTimestamp()
    });
    return true;
  } catch (e) {
    if (e.code === 6 || e.message?.includes('ALREADY_EXISTS')) return false;
    throw e;
  }
}

// Дзеркалить бронювання в публічну колекцію bookingSlots — БЕЗ жодних персональних даних
// (ім'я/телефон/email клієнта та інструктора, точка зустрічі). Анонімний відвідувач має бачити,
// які слоти зайняті, тому bookingSlots публічно читається; сам bookings — ні (firestore.rules).
exports.mirrorBookingSlot = onDocumentWritten(
  { document: 'bookings/{id}', region: 'europe-west1' },
  async event => {
    const after = event.data.after?.exists ? event.data.after.data() : null;
    const ref = admin.firestore().collection('bookingSlots').doc(event.params.id);
    if (!after || !['pending', 'confirmed'].includes(after.status)) {
      await ref.delete().catch(() => {});
      return;
    }
    await ref.set({
      instructorId: after.instructorId || null,
      date: after.date || null,
      time: after.time || null,
      duration: after.duration || 60,
      status: after.status,
    });
  }
);

const toMin = (t) => { const m = /^(\d{2}):(\d{2})$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
async function cancelIfSlotTaken(id, d) {
  try {
    const s = toMin(d.time);
    if (!d.instructorId || !d.date || s == null) return false;
    const e = s + (Number(d.duration) || 60);
    const ms = (x) => x?.toMillis?.() ?? 0;
    const snap = await admin.firestore().collection('bookings')
      .where('instructorId', '==', d.instructorId).where('date', '==', d.date).get();
    const earlier = snap.docs.some(doc => {
      if (doc.id === id) return false;
      const o = doc.data();
      if (!['pending', 'confirmed'].includes(o.status)) return false;
      const os = toMin(o.time); if (os == null) return false;
      const oe = os + (Number(o.duration) || 60);
      if (!(os < e && s < oe)) return false;
      // хто раніше створений — той і лишається (однаковий час — за id, щоб не скасувати обидва)
      return ms(o.createdAt) < ms(d.createdAt) || (ms(o.createdAt) === ms(d.createdAt) && doc.id < id);
    });
    if (!earlier) return false;
    await admin.firestore().collection('bookings').doc(id).update({ status: 'cancelled', cancelledBy: 'system', cancelReason: 'slot_taken' });
    return true;
  } catch (e) { console.error('cancelIfSlotTaken:', id, e.message); return false; }
}

// Інструктор отримує push коли клієнт бронює
exports.onBookingCreated = onDocumentCreated(
  { document: 'bookings/{id}', region: 'europe-west1', secrets: [id4Bridge.FD_ID4_SECRET] },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const d = event.data.data();
    // Інструктор, зв'язаний з ID4: спершу ліміт і заявка слоту в ID4Drive;
    // якщо запис одразу скасовано (ліміт / слот зайнято) — інструктору push не потрібен
    const linked = await id4Bridge.handleBookingCreated(event.params.id, d);
    if (linked.cancelled) return;
    // Решта інструкторів: якщо цей час уже зайняв інший активний запис (два учні одночасно або
    // сторінка з застарілим розкладом) — пізніший запис скасовується, перший лишається
    if (await cancelIfSlotTaken(event.params.id, d)) return;
    // uid інструктора — з його анкети, не з запису (поле запису пише браузер учня)
    const uid = await getInstrUserId(d.instructorId);
    if (!uid) return;
    await sendPush(
      uid,
      'Новий запис на заняття!',
      `${d.clientName || 'Учень'} — ${d.date} о ${d.time}`,
      { type: 'booking' }
    );
  }
);

// Клієнт отримує push коли інструктор підтверджує / скасовує
exports.onBookingUpdated = onDocumentUpdated(
  { document: 'bookings/{id}', region: 'europe-west1', secrets: [id4Bridge.FD_ID4_SECRET] },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const before = event.data.before.data();
    const after  = event.data.after.data();
    // Перенос з ID4Drive (id4BookingEvent змінив дату/час при незмінному статусі) — повідомляємо клієнта
    if (before.status === after.status && after.syncOrigin === 'id4' && after.syncOriginAt !== before.syncOriginAt
        && after.clientId && after.status !== 'cancelled' && (before.date !== after.date || before.time !== after.time)) {
      await sendPush(after.clientId, 'Час запису змінено', `${after.date} о ${after.time}`, { type: 'booking' });
    }
    if (before.status === after.status) return;
    // Зміну статусу не з ID4 пересилаємо в ID4Drive (для зв'язаного інструктора); помилки не блокують push
    const fwd = id4Bridge.handleBookingUpdated(event.params.id, before, after); // не кидає винятків
    if (after.status === 'cancelled' && after.cancelledBy === 'client') {
      // Клієнт скасував — сповістити інструктора
      const instrUid = await getInstrUserId(after.instructorId);
      if (instrUid) {
        await sendPush(
          instrUid,
          'Заняття скасовано клієнтом',
          `${after.clientName || 'Учень'} — ${after.date} о ${after.time}`,
          { type: 'booking' }
        );
      }
    }
    if (!after.clientId) { await fwd; return; }
    if (after.status === 'confirmed') {
      await sendPush(
        after.clientId,
        'Запис підтверджено!',
        `${after.date} о ${after.time} з ${after.instructorName || 'інструктором'}`,
        { type: 'booking' }
      );
    } else if (after.status === 'cancelled') {
      await sendPush(
        after.clientId,
        'Запис скасовано',
        after.cancelReason === 'slot_taken' ? `${after.date} о ${after.time} — цей час уже зайняли, оберіть інший` : `${after.date} о ${after.time}`,
        { type: 'booking' }
      );
    }
    await fwd;
  }
);

// Новий відгук → середня оцінка й кількість відгуків у профілі інструктора.
// Раніше це писав браузер учня, і правила дозволяли будь-кому з акаунтом поставити будь-яку оцінку.
async function recalcInstrRating(instrId) {
  if (!instrId) return;
  const fs = admin.firestore();
  const ref = fs.collection('instructors').doc(String(instrId));
  if (!(await ref.get()).exists) return;
  const snap = await fs.collection('reviews').where('instrId', '==', instrId).get();
  const ratings = snap.docs.map(d => Number(d.data().rating) || 0).filter(r => r >= 1 && r <= 5);
  const avg = ratings.length ? Math.round((ratings.reduce((s, r) => s + r, 0) / ratings.length) * 10) / 10 : 0;
  await ref.update({ rating: avg, reviews: ratings.length });
}
exports.onReviewWritten = onDocumentWritten(
  { document: 'reviews/{id}', region: 'europe-west1' },
  async event => {
    const before = event.data.before?.data(), after = event.data.after?.data();
    const ids = new Set([before?.instrId, after?.instrId].filter(Boolean));
    for (const id of ids) await recalcInstrRating(id);
  }
);

// Email інструктора — не в публічній анкеті (її читає будь-хто), а в закритому instructorPrivate/{id}.
// Сайт/адмінка пишуть email в анкету (подача без входу, редагування адміном) — тут переносимо його,
// а в анкеті лишаємо лише хеш (emailHash) для пошуку інструктора школою за email.
const crypto = require('crypto');
const emailHash = (e) => crypto.createHash('sha256').update(String(e).trim().toLowerCase()).digest('hex');
// col — 'instructors' або 'schools' (закрита пара — instructorPrivate / schoolPrivate)
async function moveInstrEmail(id, d, col = 'instructors') {
  if (!d || typeof d.email !== 'string') return false;
  const email = d.email.trim().toLowerCase();
  const fs = admin.firestore();
  const priv = col === 'schools' ? 'schoolPrivate' : 'instructorPrivate';
  if (email) await fs.collection(priv).doc(id).set({ email }, { merge: true });
  await fs.collection(col).doc(id).update({
    email: admin.firestore.FieldValue.delete(),
    emailHash: email ? emailHash(email) : admin.firestore.FieldValue.delete(),
  });
  return true;
}
exports.onInstructorEmail = onDocumentWritten(
  { document: 'instructors/{id}', region: 'europe-west1' },
  async event => {
    const after = event.data.after?.exists ? event.data.after.data() : null;
    if (!after) { await admin.firestore().collection('instructorPrivate').doc(event.params.id).delete().catch(() => {}); return; }
    await moveInstrEmail(event.params.id, after);
  }
);
// Те саме для автошкіл: email — у schoolPrivate/{id}
exports.onSchoolEmail = onDocumentWritten(
  { document: 'schools/{id}', region: 'europe-west1' },
  async event => {
    const after = event.data.after?.exists ? event.data.after.data() : null;
    if (!after) { await admin.firestore().collection('schoolPrivate').doc(event.params.id).delete().catch(() => {}); return; }
    await moveInstrEmail(event.params.id, after, 'schools');
  }
);
// Разове/повторне прибирання (якщо тригер пропустив): раз на 30 хв разом з cleanupBoardPosts
async function sweepInstrEmails() {
  const snap = await admin.firestore().collection('instructors').where('email', '>=', '').get();
  let n = 0;
  for (const d of snap.docs) if (await moveInstrEmail(d.id, d.data())) n++;
  const ss = await admin.firestore().collection('schools').where('email', '>=', '').get();
  for (const d of ss.docs) if (await moveInstrEmail(d.id, d.data(), 'schools')) n++;
  if (n) console.log('sweepInstrEmails: перенесено email з анкет:', n);
  // старі чати: email інструктора — з instructorPrivate (нижній регістр), uid — з анкети
  const chats = await admin.firestore().collection('chats').get();
  for (const c of chats.docs) await fixChatIdent(c.ref, c.data()).catch(() => {});
}

// Фото в анкетах/відгуках: стискаємо і (якщо ввімкнено Storage) переносимо туди — у документі лишається посилання
for (const [name, col] of [['onInstructorPhotos', 'instructors'], ['onSchoolPhotos', 'schools'], ['onReviewPhotos', 'reviews']]) {
  exports[name] = onDocumentWritten(
    { document: `${col}/{id}`, region: 'europe-west1', memory: '512MiB' },
    async event => {
      const before = event.data.before?.exists ? event.data.before.data() : null;
      const after = event.data.after?.exists ? event.data.after.data() : null;
      if (!after) { await photos.dropDocFiles(col, event.params.id); return; }
      await photos.processDoc(col, event.params.id, after, before);
    }
  );
}

// Чат: uid і email інструктора — справжні (з анкети й instructorPrivate), а не ті, що прислав браузер.
// Сайт учня email інструктора більше не знає — його дописує сервер, щоб інструктор бачив чат.
async function fixChatIdent(ref, c) {
    if (!c || !c.instrId) return;
    const fs = admin.firestore();
    const [i, p] = await Promise.all([fs.collection('instructors').doc(String(c.instrId)).get(), fs.collection('instructorPrivate').doc(String(c.instrId)).get()]);
    if (!i.exists) return;
    const want = { instrUserId: i.data().userId || null, instrEmail: (p.exists && p.data().email) || '' };
    if ((c.instrUserId || null) === want.instrUserId && (c.instrEmail || '') === want.instrEmail) return;
    await ref.update(want);
}
exports.onChatIdent = onDocumentWritten(
  { document: 'chats/{chatId}', region: 'europe-west1' },
  async event => {
    if (!event.data.after?.exists) return;
    await fixChatIdent(event.data.after.ref, event.data.after.data());
  }
);

// Адмін отримує push коли подана нова анкета інструктора
exports.onInstructorCreated = onDocumentCreated(
  { document: 'instructors/{id}', region: 'europe-west1' },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const d = event.data.data();
    if (d.status !== 'pending') return;
    const adminUid = await getAdminUid();
    if (!adminUid) return;
    await sendPush(
      adminUid,
      'Нова анкета інструктора!',
      `${d.name || 'Інструктор'} — ${d.phone || d.email || ''}`,
      { type: 'admin' },
      'https://finddrive.in.ua/admin.html'
    );
  }
);

// Адмін отримує push коли подана нова анкета школи
exports.onSchoolCreated = onDocumentCreated(
  { document: 'schools/{id}', region: 'europe-west1' },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const d = event.data.data();
    if (d.status !== 'pending') return;
    const adminUid = await getAdminUid();
    if (!adminUid) return;
    await sendPush(
      adminUid,
      'Нова анкета школи!',
      `${d.name || 'Автошкола'} — ${d.phone || d.email || ''}`,
      { type: 'admin' },
      'https://finddrive.in.ua/admin.html'
    );
  }
);

// Адмін отримує push коли реєструється новий користувач (перший запис у users/{uid} —
// створюється при першому вході для всіх — і учнів, і майбутніх інструкторів чи шкіл,
// ще до того, як людина подасть анкету інструктора чи школи)
exports.onUserCreated = onDocumentCreated(
  { document: 'users/{uid}', region: 'europe-west1' },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const d = event.data.data();
    if (d.email === ADMIN_EMAIL) return; // не сповіщати адміна про його ж власний акаунт
    const adminUid = await getAdminUid();
    if (!adminUid || adminUid === event.params.uid) return;
    await sendPush(
      adminUid,
      'Новий користувач зареєструвався!',
      `${d.name || d.email || 'Користувач'}`,
      { type: 'admin' },
      'https://finddrive.in.ua/admin.html'
    );
  }
);

// Поточний зсув Europe/Kyiv від UTC у хвилинах (враховує літній/зимовий час)
function kyivOffsetMinutes(date) {
  const utcStr  = date.toLocaleString('en-US', { timeZone: 'UTC' });
  const kyivStr = date.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' });
  return (new Date(kyivStr) - new Date(utcStr)) / 60000;
}

// Перетворює дату+час запису (в Europe/Kyiv) на реальний UTC-момент
function bookingDateTimeUtc(dateStr, timeStr, offsetMin) {
  const naive = new Date(`${dateStr}T${timeStr}:00Z`);
  return new Date(naive.getTime() - offsetMin * 60000);
}

// Нагадування учню й інструктору за ~2 год до підтвердженого заняття
exports.sendLessonReminders = onSchedule(
  { schedule: 'every 30 minutes', region: 'europe-west1' },
  async () => {
    const now = new Date();
    const offsetMin = kyivOffsetMinutes(now);
    const windowStart = new Date(now.getTime() + 105 * 60 * 1000); // +1год45хв
    const windowEnd   = new Date(now.getTime() + 135 * 60 * 1000); // +2год15хв

    const snap = await admin.firestore().collection('bookings')
      .where('status', '==', 'confirmed')
      .get();

    for (const doc of snap.docs) {
      const d = doc.data();
      // reminderSent = "дата час" уроку, про який нагадали: після перенесення нагадування прийде знову
      // (старі записи мають true — їх не чіпаємо)
      if (!d.date || !d.time || d.reminderSent === true || d.reminderSent === `${d.date} ${d.time}`) continue;
      const lessonAt = bookingDateTimeUtc(d.date, d.time, offsetMin);
      if (lessonAt < windowStart || lessonAt > windowEnd) continue;

      const locHint = d.meetingPoint?.label ? ` — ${d.meetingPoint.label}` : '';
      // вікно ~2 год може перейти через північ — тоді «завтра», а не «сьогодні»
      const dayWord = d.date === new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(now) ? 'Сьогодні' : 'Завтра';
      if (d.clientId) {
        await sendPush(d.clientId, 'Нагадування про урок', `${dayWord} о ${d.time}${locHint}`, { type: 'booking' });
      }
      const instrUid = await getInstrUserId(d.instructorId);
      if (instrUid) {
        await sendPush(instrUid, 'Нагадування про урок', `${d.clientName || 'Учень'} — ${dayWord.toLowerCase()} о ${d.time}${locHint}`, { type: 'booking' });
      }
      await doc.ref.update({ reminderSent: `${d.date} ${d.time}` });
    }
  }
);

// Щоденне прибирання минулих дат з availability інструкторів —
// документ інструктора не повинен рости вічно, старі слоти нікому не потрібні
exports.cleanupOldAvailability = onSchedule(
  { schedule: 'every day 03:00', timeZone: 'Europe/Kyiv', region: 'europe-west1' },
  async () => {
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
    const snap = await admin.firestore().collection('instructors').get();

    let batch = admin.firestore().batch();
    let opsInBatch = 0;
    let touchedDocs = 0;

    for (const doc of snap.docs) {
      const availability = doc.data().availability;
      if (!availability || typeof availability !== 'object') continue;
      const staleKeys = Object.keys(availability).filter(dateStr => dateStr < todayStr);
      if (!staleKeys.length) continue;

      const updates = {};
      staleKeys.forEach(k => { updates[`availability.${k}`] = admin.firestore.FieldValue.delete(); });
      batch.update(doc.ref, updates);
      opsInBatch++;
      touchedDocs++;

      if (opsInBatch >= 400) {
        await batch.commit();
        batch = admin.firestore().batch();
        opsInBatch = 0;
      }
    }
    if (opsInBatch > 0) await batch.commit();
    console.log(`cleanupOldAvailability: очищено ${touchedDocs} документ(ів) інструкторів`);
  }
);

// Push при новому повідомленні в чаті
exports.onChatMessage = onDocumentCreated(
  { document: 'chats/{chatId}/messages/{msgId}', region: 'europe-west1' },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const msg    = event.data.data();
    const chatId = event.params.chatId;

    const chatSnap = await admin.firestore().collection('chats').doc(chatId).get();
    if (!chatSnap.exists) return;
    const chat = chatSnap.data();

    const senderUid = msg.uid;
    const text = msg.text || 'Нове повідомлення';

    if (senderUid === chat.studentId) {
      const instrUid = await getInstrUserId(chatId.split('_')[0]);
      await sendPush(
        instrUid,
        `Повідомлення від ${chat.studentName || 'учня'}`,
        text,
        { type: 'chat', chatId, instrId: chatId.split('_')[0] }
      );
    } else {
      await sendPush(
        chat.studentId,
        `Повідомлення від ${chat.instrName || 'інструктора'}`,
        text,
        { type: 'chat', chatId, instrId: chatId.split('_')[0] }
      );
    }
  }
);

function icsEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}
function icsStamp(d) {
  return d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

// Публічний ICS-фід записів учня/інструктора для підписки в Google/Apple Calendar.
// Авторизація — через непередбачуваний calToken у query (календарні застосунки не можуть
// слати Firebase Auth заголовки при періодичному опитуванні), тому це відкритий HTTP endpoint,
// а не Callable/Firestore-функція — читаємо напряму через Admin SDK (firestore.rules тут ні до чого).
exports.icsFeed = functionsV1.region('europe-west1').https.onRequest(async (req, res) => {
  const token = String(req.query.token || '');
  if (!token) { res.status(400).send('Missing token'); return; }

  try {
    let calName = 'FindDrive', bookings = [];

    // Токен інструктора — лише з закритого instructorPrivate (старі токени з публічних анкет не діють)
    const privSnap = /^[0-9a-f]{48}$/.test(token) ? await admin.firestore().collection('instructorPrivate').where('calToken', '==', token).limit(1).get() : { empty: true };
    const instr = privSnap.empty ? null : await admin.firestore().collection('instructors').doc(privSnap.docs[0].id).get();
    if (instr && instr.exists) {
      if (instr.data().calendarSyncEnabled === false) { res.status(403).send('Sync disabled'); return; }
      calName = `FindDrive — ${instr.data().name || 'Інструктор'}`;
      const [s1, s2] = await Promise.all([
        admin.firestore().collection('bookings').where('instructorId', '==', instr.id).where('status', '==', 'confirmed').get(),
        admin.firestore().collection('bookings').where('instructorId', '==', instr.id).where('status', '==', 'pending').get(),
      ]);
      bookings = [...s1.docs, ...s2.docs].map(d => ({ ...d.data(), _id: d.id, _who: 'client' }));
    } else {
      const userSnap = await admin.firestore().collection('users').where('calToken', '==', token).limit(1).get();
      if (userSnap.empty) { res.status(404).send('Not found'); return; }
      const user = userSnap.docs[0];
      if (user.data().calendarSyncEnabled === false) { res.status(403).send('Sync disabled'); return; }
      calName = `FindDrive — ${user.data().name || 'Учень'}`;
      const [s1, s2] = await Promise.all([
        admin.firestore().collection('bookings').where('clientId', '==', user.id).where('status', '==', 'confirmed').get(),
        admin.firestore().collection('bookings').where('clientId', '==', user.id).where('status', '==', 'pending').get(),
      ]);
      bookings = [...s1.docs, ...s2.docs].map(d => ({ ...d.data(), _id: d.id, _who: 'instructor' }));
    }

    const lines = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FindDrive//Calendar Feed//UK', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      `X-WR-CALNAME:${icsEscape(calName)}`, 'X-WR-TIMEZONE:Europe/Kyiv',
      'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H',
    ];
    bookings.forEach(bk => {
      if (!bk.date || !bk.time) return;
      const offsetMin = kyivOffsetMinutes(new Date(`${bk.date}T12:00:00Z`));
      const start = bookingDateTimeUtc(bk.date, bk.time, offsetMin);
      const end   = new Date(start.getTime() + (bk.duration || 60) * 60000);
      const who   = bk._who === 'client' ? (bk.clientName || 'Учень') : (bk.instructorName || 'Інструктор');
      const loc   = bk.meetingPoint?.label || bk.area || '';
      lines.push(
        'BEGIN:VEVENT',
        `UID:finddrive-${bk._id}@finddrive.in.ua`,
        `DTSTAMP:${icsStamp(new Date())}`,
        `DTSTART:${icsStamp(start)}`,
        `DTEND:${icsStamp(end)}`,
        `SUMMARY:${icsEscape('Заняття з водіння — ' + who)}`,
      );
      if (loc) lines.push(`LOCATION:${icsEscape(loc)}`);
      lines.push(`STATUS:${bk.status === 'confirmed' ? 'CONFIRMED' : 'TENTATIVE'}`, 'END:VEVENT');
    });
    lines.push('END:VCALENDAR');

    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=1800');
    res.status(200).send(lines.join('\r\n'));
  } catch (e) {
    console.error('icsFeed error:', e.message);
    res.status(500).send('Internal error');
  }
});

// Дошка оголошень: не більше 6 активних постів на одного автора одночасно —
// найстаріші зайві видаляються автоматично, коли з'являється новий понад ліміт.
// Без orderBy у запиті навмисно — це збереже перший composite-індекс невимогливим.
exports.onBoardPostCreated = onDocumentCreated(
  { document: 'boardPosts/{id}', region: 'europe-west1' },
  async event => {
    if (!(await claimEventOnce(event.id))) return;
    const d = event.data.data();
    if (!d.authorId) return;
    const snap = await admin.firestore().collection('boardPosts')
      .where('authorId', '==', d.authorId)
      .get();
    const excess = snap.docs.length - 6;
    if (excess <= 0) return;
    const sorted = snap.docs.sort((a, b) => (a.data().createdAt?.toMillis?.() || 0) - (b.data().createdAt?.toMillis?.() || 0));
    const batch = admin.firestore().batch();
    sorted.slice(0, excess).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
);

// Прибирає з дошки оголошення, час слоту яких уже минув
exports.cleanupBoardPosts = onSchedule(
  { schedule: 'every 30 minutes', region: 'europe-west1' },
  async () => {
    const now = new Date();
    const offsetMin = kyivOffsetMinutes(now);
    const snap = await admin.firestore().collection('boardPosts').get();
    let batch = admin.firestore().batch();
    let opsInBatch = 0, removed = 0;
    for (const doc of snap.docs) {
      const d = doc.data();
      if (!d.date || !d.timeTo) continue;
      const endsAt = bookingDateTimeUtc(d.date, d.timeTo, offsetMin);
      if (endsAt > now) continue;
      batch.delete(doc.ref);
      opsInBatch++; removed++;
      if (opsInBatch >= 400) { await batch.commit(); batch = admin.firestore().batch(); opsInBatch = 0; }
    }
    if (opsInBatch > 0) await batch.commit();
    // Старі токени календаря з публічних анкет (тепер вони в instructorPrivate) — прибираємо
    const leak = await admin.firestore().collection('instructors').where('calToken', '!=', '').get();
    for (const d of leak.docs) await d.ref.update({ calToken: admin.firestore.FieldValue.delete() });
    if (leak.size) console.log('cleanupBoardPosts: прибрано calToken з анкет:', leak.size);
    await sweepInstrEmails().catch(e => console.error('sweepInstrEmails:', e.message));
    const ph = await photos.sweepPhotos().catch(e => (console.error('sweepPhotos:', e.message), 0));
    if (ph) console.log('cleanupBoardPosts: оброблено фото в анкетах:', ph);
    console.log(`cleanupBoardPosts: видалено ${removed} прострочених оголошень`);
  }
);
