import { chromium } from 'playwright';
import fs from 'node:fs';

const CITY = process.env.DTEK_CITY || '';
const STREET = process.env.DTEK_STREET || '';
const HOUSE = process.env.DTEK_HOUSE || '';

if (!CITY || !STREET || !HOUSE) {
  console.error('Missing DTEK_CITY, DTEK_STREET, or DTEK_HOUSE secrets');
  process.exit(1);
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseKyivDateTimeMs(str) {
  const m = String(str || '').match(/(\d{1,2}):(\d{2})\s+(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const dd = Number(m[3]);
  const mo = Number(m[4]);
  const yyyy = Number(m[5]);

  const guessUtc = Date.UTC(yyyy, mo - 1, dd, hh, mm, 0);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(guessUtc));

  const p = {};
  for (const x of parts) p[x.type] = Number(x.value);
  const kyivAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const offsetMs = kyivAsUtc - guessUtc;
  return guessUtc - offsetMs;
}

function isEndExpired(endStr) {
  const endMs = parseKyivDateTimeMs(endStr);
  if (endMs === null) return false;
  return Date.now() >= endMs;
}

async function notifySvitlobot(state, { isUpdate = false, prevMsgId = null } = {}) {
  const token = process.env.TG_BOT_TOKEN || '';
  const chatId = process.env.SVITLOBOT_CHAT_ID || '';
  if (!token || !chatId) return null;

  // Если в "Світлобот" нужны СТРОГО аварийные ремонтные работы
  // (без общих экстренных отключений), раскомментируйте строку ниже:
  // if (!state.reason.toLowerCase().includes('ремонт')) return null;

  const title = escHtml(state.reason || 'Аварійні ремонтні роботи');
  const lines = [];
  if (isUpdate) {
    lines.push('🔄<b>Оновлено.</b>');
  }
  lines.push(`⚠️<b>${title}</b>`);
  if (state.start) {
    lines.push(`Час початку – <b>${escHtml(state.start)}</b>`);
  }
  if (state.end) {
    const endClean = state.end.replace(/^до\s+/i, '');
    lines.push(`Орієнтовний час відновлення електроенергії – <b>до ${escHtml(endClean)}</b>`);
  }

  let newMsgId = null;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML'
      })
    });
    const text = await res.text();
    if (!res.ok) {
      console.warn('Svitlobot notify failed:', res.status, text);
      return null;
    }
    try {
      const data = JSON.parse(text);
      newMsgId = data?.result?.message_id ?? null;
    } catch {}
    console.log('Svitlobot notification sent. message_id:', newMsgId);
  } catch (err) {
    console.warn('Svitlobot notify error:', err?.message || String(err));
    return null;
  }

  if (isUpdate && prevMsgId) {
    try {
      const delRes = await fetch(`https://api.telegram.org/bot${token}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: prevMsgId
        })
      });
      if (!delRes.ok) {
        console.warn('Svitlobot deleteMessage failed:', delRes.status, await delRes.text());
      } else {
        console.log('Previous Svitlobot message deleted:', prevMsgId);
      }
    } catch (err) {
      console.warn('Svitlobot deleteMessage error:', err?.message || String(err));
    }
  }

  return newMsgId;
}

async function notifySvitlobotCleared() {
  const token = process.env.TG_BOT_TOKEN || '';
  const chatId = process.env.SVITLOBOT_CHAT_ID || '';
  if (!token || !chatId) return;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: '✅<b>Аварійні роботи не фіксуються.</b>',
        parse_mode: 'HTML'
      })
    });
    if (!res.ok) {
      console.warn('Svitlobot cleared notify failed:', res.status, await res.text());
    } else {
      console.log('Svitlobot cleared notification sent.');
    }
  } catch (err) {
    console.warn('Svitlobot cleared notify error:', err?.message || String(err));
  }
}

const browser = await chromium.launch({
  headless: true,
  args: ['--disable-blink-features=AutomationControlled', '--no-sandbox']
});

const context = await browser.newContext({
  locale: 'uk-UA',
  timezoneId: 'Europe/Kyiv',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
});

const page = await context.newPage();
await page.addInitScript(() => {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
});

await page.route('**/*', (route) => {
  const type = route.request().resourceType();
  if (type === 'image' || type === 'media' || type === 'font' || type === 'stylesheet') {
    return route.abort();
  }
  return route.continue();
});

let json = null;
let lastError = '';

try {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log(`Attempt ${attempt}/3: opening DTEK page...`);
      const resp = await page.goto('https://www.dtek-krem.com.ua/ua/shutdowns', {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      const httpStatus = resp ? resp.status() : 0;
      console.log(`Page HTTP status: ${httpStatus}`);

      if (httpStatus >= 500 || httpStatus === 429) {
        throw new Error(`Site overloaded (HTTP ${httpStatus})`);
      }

      await page.waitForSelector('meta[name="csrf-token"]', {
        state: 'attached',
        timeout: 30000
      });

      const ajaxRes = await page.evaluate(async ({ city, street }) => {
        const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
        const updateFact = window.DisconSchedule?.fact?.update || '';
        const params = new URLSearchParams();
        params.append('method', 'getHomeNum');
        params.append('data[0][name]', 'city');
        params.append('data[0][value]', city);
        params.append('data[1][name]', 'street');
        params.append('data[1][value]', street);
        if (updateFact) {
          params.append('data[2][name]', 'updateFact');
          params.append('data[2][value]', updateFact);
        }

        const res = await fetch('/ua/ajax', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
            'X-CSRF-Token': csrf
          },
          body: params.toString()
        });
        const text = await res.text();
        return { status: res.status, text };
      }, { city: CITY, street: STREET });

      if (ajaxRes.status !== 200) {
        throw new Error(`AJAX failed with HTTP ${ajaxRes.status}`);
      }

      const parsed = JSON.parse(ajaxRes.text);
      if (!parsed?.data) {
        throw new Error('AJAX response has no data field');
      }

      json = parsed;
      break;
    } catch (err) {
      lastError = err?.message || String(err);
      console.warn(`Attempt ${attempt} failed: ${lastError}`);
      if (attempt < 3) {
        await page.waitForTimeout(5000);
      }
    }
  }
} finally {
  await browser.close();
}

let prevState = null;
if (fs.existsSync('status.json')) {
  try { prevState = JSON.parse(fs.readFileSync('status.json', 'utf8')); } catch {}
}

if (!json) {
  if (prevState) {
    if (prevState.emerg === 1 && isEndExpired(prevState.end)) {
      await notifySvitlobotCleared();
      const cleared = {
        ok: 1,
        emerg: 0,
        type: '',
        reason: '',
        start: '',
        end: '',
        updated: prevState.updated || '',
        svitlobot_msg_id: null
      };
      fs.writeFileSync('status.json', JSON.stringify(cleared, null, 2) + '\n', 'utf8');
      console.log('DTEK unavailable, but previous emergency end time passed. Cleared status.json.');
    } else {
      console.warn(`DTEK unavailable (${lastError}). Keeping previous status.json.`);
    }
    process.exit(0);
  }
  console.error(`All attempts failed: ${lastError}`);
  process.exit(1);
}

const houseData = json?.data?.[HOUSE];
if (!houseData) {
  console.error('House key not found in response. Available keys count:', Object.keys(json?.data || {}).length);
  process.exit(1);
}

let subType = String(houseData.sub_type || '').trim();
let startDate = String(houseData.start_date || '').trim();
let endDate = String(houseData.end_date || '').trim();
let typeCode = String(houseData.type || '').trim();
const updated = String(json.updateTimestamp || '').trim();

const low = subType.toLowerCase();
const isStabilization =
  low.includes('стабілізац') ||
  low.includes('згідно графіку') ||
  low.includes('по графіку');

let isEmerg =
  !isStabilization &&
  (
    low.includes('екстре') ||
    low.includes('аварій') ||
    low.includes('без застосування графіку') ||
    low.includes('гав')
  );

if (isEmerg && isEndExpired(endDate)) {
  console.log(`Emergency end time (${endDate}) has passed. Treating as inactive.`);
  isEmerg = false;
}

if (!isEmerg) {
  if (subType) {
    console.log(`Ignoring non-emergency outage status: "${subType}"`);
  }
  typeCode = '';
  subType = '';
  startDate = '';
  endDate = '';
}

const nextState = {
  ok: 1,
  emerg: isEmerg ? 1 : 0,
  type: typeCode,
  reason: subType,
  start: startDate,
  end: endDate,
  updated,
  svitlobot_msg_id: isEmerg ? (prevState?.svitlobot_msg_id ?? null) : null
};

const changed =
  !prevState ||
  prevState.emerg !== nextState.emerg ||
  prevState.reason !== nextState.reason ||
  prevState.start !== nextState.start ||
  prevState.end !== nextState.end;

if (changed) {
  if (nextState.emerg === 1) {
    const isUpdate = prevState?.emerg === 1;
    const prevMsgId = isUpdate ? (prevState?.svitlobot_msg_id ?? null) : null;
    const newMsgId = await notifySvitlobot(nextState, { isUpdate, prevMsgId });
    if (newMsgId) {
      nextState.svitlobot_msg_id = newMsgId;
    }
  } else {
    if (prevState?.emerg === 1) {
      await notifySvitlobotCleared();
    }
    nextState.svitlobot_msg_id = null;
  }

  fs.writeFileSync('status.json', JSON.stringify(nextState, null, 2) + '\n', 'utf8');
  console.log('Status changed and saved:', JSON.stringify(nextState));
} else {
  console.log('No status change. Current:', JSON.stringify({ emerg: nextState.emerg, start: nextState.start, end: nextState.end }));
}
