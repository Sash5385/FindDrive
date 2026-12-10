// Звіт Android vitals (Play Developer Reporting API) для кількох застосунків.
// Вхід: env PLAY_SERVICE_ACCOUNT_JSON, PACKAGES (через кому). Вихід: Markdown у stdout,
// ::warning для GitHub Actions, якщо показник вище порогу «поганої поведінки» Google Play.
import crypto from 'node:crypto';

const API = 'https://playdeveloperreporting.googleapis.com/v1beta1';
const SCOPE = 'https://www.googleapis.com/auth/playdeveloperreporting';
// Пороги Google Play (user-perceived, середнє за 7 днів), %
const LIMITS = { crash: 1.09, anr: 0.47 };

const sa = JSON.parse(process.env.PLAY_SERVICE_ACCOUNT_JSON || '{}');
const packages = (process.env.PACKAGES || '').split(',').map(s => s.trim()).filter(Boolean);
if (!sa.client_email || !sa.private_key) { console.error('PLAY_SERVICE_ACCOUNT_JSON порожній або некоректний'); process.exit(1); }

const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

async function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const body = b64({ iss: sa.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${body}.${sig}` }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error(`OAuth: ${JSON.stringify(j)}`);
  return j.access_token;
}

const TOKEN = await token();
async function call(path, body) {
  const r = await fetch(`${API}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${j?.error?.message || ''}`.trim());
  return j;
}

// Останні 7 днів, що вже пораховані (DAILY — лише America/Los_Angeles)
async function metric(pkg, set, metrics) {
  const info = await call(`apps/${pkg}/${set}`);
  const fr = (info.freshnessInfo?.freshnesses || []).find(f => f.aggregationPeriod === 'DAILY');
  if (!fr?.latestEndTime) return null;
  const end = fr.latestEndTime;
  const d = new Date(Date.UTC(end.year, end.month - 1, end.day - 7));
  const tz = { id: 'America/Los_Angeles' };
  const res = await call(`apps/${pkg}/${set}:query`, {
    timelineSpec: {
      aggregationPeriod: 'DAILY',
      startTime: { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), timeZone: tz },
      endTime: { year: end.year, month: end.month, day: end.day, timeZone: tz },
    },
    metrics,
  });
  const rows = res.rows || [];
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  const val = name => {
    const m = (last.metrics || []).find(x => x.metric === name);
    return m?.decimalValue?.value != null ? Number(m.decimalValue.value) : null;
  };
  return { day: `${end.year}-${String(end.month).padStart(2, '0')}-${String(end.day).padStart(2, '0')}`, val };
}

const pct = v => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);
const out = [`# Android vitals — ${new Date().toISOString().slice(0, 10)}`, ''];
let bad = false;

for (const pkg of packages) {
  out.push(`## ${pkg}`, '');
  try {
    const c = await metric(pkg, 'crashRateMetricSet', ['userPerceivedCrashRate7dUserWeighted', 'crashRate7dUserWeighted', 'distinctUsers']);
    const a = await metric(pkg, 'anrRateMetricSet', ['userPerceivedAnrRate7dUserWeighted', 'anrRate7dUserWeighted', 'distinctUsers']);
    if (!c && !a) { out.push('Даних ще немає (мало користувачів або застосунок не опубліковано).', ''); continue; }
    const uc = c?.val('userPerceivedCrashRate7dUserWeighted');
    const ua = a?.val('userPerceivedAnrRate7dUserWeighted');
    const flag = (v, lim) => (v != null && v * 100 > lim ? ' ⚠️' : '');
    out.push(`Дані по: ${c?.day || a?.day}, користувачів за день: ${c?.val('distinctUsers') ?? a?.val('distinctUsers') ?? '—'}`, '',
      '| Показник (7 днів) | Значення | Поріг Play |', '|---|---|---|',
      `| Креші (user-perceived) | ${pct(uc)}${flag(uc, LIMITS.crash)} | ${LIMITS.crash}% |`,
      `| Креші (усі) | ${pct(c?.val('crashRate7dUserWeighted'))} | — |`,
      `| ANR (user-perceived) | ${pct(ua)}${flag(ua, LIMITS.anr)} | ${LIMITS.anr}% |`,
      `| ANR (усі) | ${pct(a?.val('anrRate7dUserWeighted'))} | — |`, '');
    for (const [v, lim, name] of [[uc, LIMITS.crash, 'креші'], [ua, LIMITS.anr, 'ANR']]) {
      if (v != null && v * 100 > lim) { bad = true; console.error(`::warning::${pkg}: ${name} ${pct(v)} > ${lim}%`); }
    }
    // Топ проблем (за замовчуванням API — останні 30 днів)
    const iss = (await call(`apps/${pkg}/errorIssues:search?pageSize=50`)).errorIssues || [];
    iss.sort((x, y) => Number(y.errorReportCount || 0) - Number(x.errorReportCount || 0));
    if (iss.length) {
      out.push('| Тип | Причина | Де | Звітів | Користувачів | Остання версія |', '|---|---|---|---|---|---|');
      for (const i of iss.slice(0, 10)) {
        const cell = s => String(s || '—').replace(/\|/g, '\\|').slice(0, 80);
        out.push(`| ${i.type || '—'} | ${cell(i.cause)} | ${cell(i.location)} | ${i.errorReportCount || 0} | ${i.distinctUsers || 0} | ${i.lastAppVersion?.versionCode || '—'} |`);
      }
      out.push('');
    } else out.push('Помилок за період немає.', '');
  } catch (e) {
    out.push(`❌ ${e.message} — перевірте, що сервісному акаунту в Play Console надано доступ до цього застосунку (перегляд даних застосунку).`, '');
    console.error(`::warning::${pkg}: ${e.message}`);
  }
}

console.log(out.join('\n'));
if (bad && process.env.FAIL_ON_BAD === '1') process.exit(2);
