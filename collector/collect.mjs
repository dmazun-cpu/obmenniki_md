// Сборщик курсов: читает sources.json, забирает курсы, геокодирует адреса, пишет web/data/rates.json
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import * as cheerio from 'cheerio';

console.log('collector v3 (tilda fix)');
const UA = 'ObmennikiMD/0.1 (personal project; see README)';
const OUT = 'web/data/rates.json', GEO = 'collector/geocache.json';
const CODE = /\b(EUR|USD|RON|UAH|RUB|GBP|CHF)\b/;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = async (p, d) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return d; } };
const num = s => parseFloat(s.replace(',', '.'));

// Не ходим на страницы, которые запрещены в robots.txt
async function allowed(url) {
  try {
    const u = new URL(url);
    const r = await fetch(u.origin + '/robots.txt', { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return true;
    let star = false; const dis = [];
    for (const line of (await r.text()).split(/\r?\n/)) {
      const m = line.match(/^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i);
      if (!m) continue;
      const k = m[1].toLowerCase();
      if (k === 'user-agent') star = m[2] === '*';
      else if (star && k === 'disallow' && m[2]) dis.push(m[2]);
    }
    return !dis.some(p => u.pathname.startsWith(p));
  } catch { return true; }
}

// Универсальный разбор: строка таблицы с кодом валюты и двумя числами (покупка, продажа)
function parse(html) {
  const $ = cheerio.load(html), rates = {};
  // Карточки Tilda (Deghest): заголовок «EUR / Euro», в описании «20.02 | 20.21» (покупка | продажа)
  $('.t-card__title').each((_, el) => {
    $(el).find('br').replaceWith(' '); // «EUR<br>Euro» иначе склеивается в «EUREuro»
    const code = $(el).text().toUpperCase().match(CODE)?.[1];
    const box = $(el).closest('.t490__wrappercenter'), scope = box.length ? box : $(el).parent();
    const m = scope.find('.t-card__descr').text().replace(/\s+/g, ' ').match(/(\d+[.,]\d+)\s*\|\s*(\d+[.,]\d+)/);
    if (code && m && !rates[code]) {
      const buy = num(m[1]), sell = num(m[2]);
      if (buy <= sell) rates[code] = [buy, sell];
    }
  });
  // Запасной вариант: строки обычных таблиц
  $('tr').each((_, tr) => {
    const cells = $(tr).find('th,td').map((_, c) => $(c).text().trim().replace(/\s+/g, ' ')).get();
    const code = cells.map(c => c.toUpperCase().match(CODE)).find(Boolean)?.[1];
    const n = cells.filter(c => /^\d+([.,]\d+)?$/.test(c)).map(num);
    if (code && n.length >= 2 && !rates[code]) {
      const [buy, sell] = n.slice(-2);
      if (buy <= sell) rates[code] = [buy, sell];
    }
  });
  const m = $('body').text().match(/\b(\d{2})[./](\d{2})[./](\d{4})\b/);
  return { rates, date: m ? `${m[3]}-${m[2]}-${m[1]}` : null };
}

// Адрес -> координаты (Nominatim, не чаще 1 запроса в секунду, результат кэшируется)
async function geocode(q, cache) {
  if (cache[q]) return cache[q];
  await sleep(1100);
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q), { headers: { 'user-agent': UA } });
    const j = r.ok ? await r.json() : [];
    if (j[0]) return (cache[q] = { lat: +j[0].lat, lon: +j[0].lon });
  } catch {}
  return null;
}

const sources = await readJson('collector/sources.json', []);
const prev = Object.fromEntries(((await readJson(OUT, {})).branches || []).map(b => [b.id, b]));
const cache = await readJson(GEO, {});
const now = new Date().toISOString();
let ok = 0; const branches = [];

for (const s of sources) {
  const p = prev[s.id] || {};
  const g = s.lat != null ? { lat: s.lat, lon: s.lon } : await geocode(`${s.address}, ${s.city || 'Chișinău'}, Moldova`, cache);
  const b = { id: s.id, name: s.name, address: s.address, phone: s.phone || '', hours: s.hours || '', url: s.url || '',
    lat: g?.lat ?? p.lat ?? null, lon: g?.lon ?? p.lon ?? null, rates: {}, source_date: null, fetched_at: null, status: 'no-source' };
  if (s.enabled !== false && s.url) {
    try {
      if (!(await allowed(s.url))) throw new Error('запрещено в robots.txt');
      const res = await fetch(s.url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const html = await res.text();
      const { rates, date } = parse(html);
      if (!Object.keys(rates).length) {
        const $ = cheerio.load(html);
        throw new Error(`курсы не найдены (адрес: ${res.url}; ${html.length} байт; заголовок: "${$('title').text().trim().slice(0, 60)}"; карточек Tilda: ${$('.t-card__title').length}; текст: "${$('body').text().replace(/\s+/g, ' ').trim().slice(0, 150)}")`);
      }
      Object.assign(b, { rates, source_date: date || now.slice(0, 10), fetched_at: now, status: 'ok' }); ok++;
    } catch (e) {
      console.error(`${s.id}: ${e.message}`);
      Object.assign(b, { rates: p.rates || {}, source_date: p.source_date || null, fetched_at: p.fetched_at || null, status: 'error', error: e.message });
    }
  }
  branches.push(b);
}

await mkdir('web/data', { recursive: true });
await writeFile(GEO, JSON.stringify(cache, null, 1));
await writeFile(OUT, JSON.stringify({ generated_at: now, branches }, null, 1));
console.log(`Готово: ${ok} из ${sources.filter(s => s.enabled !== false).length} источников обновлено`);
if (!ok && sources.some(s => s.enabled !== false)) process.exit(1);
