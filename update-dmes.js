import 'dotenv/config';
import puppeteer from 'puppeteer';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function parsePrice(text) {
  if (!text) return 0;

  const clean = text.replace(/\s/g, '').replace(/,/g, '.').toUpperCase();

  const kMatch = clean.match(/(\d+(\.\d+)?)K/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const mMatch = clean.match(/(\d+(\.\d+)?)M/);
  if (mMatch) return Math.round(parseFloat(mMatch[1]) * 1000000);

  const numberMatch = clean.match(/\d{1,3}(\.\d{3})+/);
  if (numberMatch) return parseInt(numberMatch[0].replace(/\./g, ''), 10);

  return parseInt(clean.replace(/[^\d]/g, ''), 10) || 0;
}

function makeId(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function isValid(name) {
  if (!name) return false;

  const n = name.toLowerCase().trim();

  if (
    n.includes('intro') ||
    n.includes('gold') ||
    n.includes('silver') ||
    n.includes('bronze') ||
    n.includes('daily') ||
    n.includes('bafana') ||
    n.includes('fut.gg') ||
    n.startsWith('in ') ||
    n.length < 4
  ) {
    return false;
  }

  return true;
}

function detectCategory(name) {
  const n = name.toLowerCase();

  if (n.includes('icon')) return 'Icons';

  if (
    n.includes('upgrade') ||
    n.includes('player pick') ||
    n.includes('pick')
  ) {
    return 'Upgrades';
  }

  return 'Players';
}

function isAllowedByCategory(dme) {
  const n = dme.name.toLowerCase();

  if (dme.category === 'Icons') return true;
  if (dme.category === 'Players') return true;

  if (dme.category === 'Upgrades') {
    return n.includes('player pick') || n.includes('icon');
  }

  return false;
}

async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let total = 0;
      const distance = 400;

      const timer = setInterval(() => {
        window.scrollBy(0, distance);
        total += distance;

        if (total >= document.body.scrollHeight) {
          clearInterval(timer);
          resolve();
        }
      }, 250);
    });
  });
}

async function scrape() {
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage'
    ],
  });

  const page = await browser.newPage();

  await page.goto('https://www.fut.gg/sbc/', {
    waitUntil: 'networkidle2',
    timeout: 60000
  });

  await new Promise(r => setTimeout(r, 5000));

  await autoScroll(page);

  const dmes = await page.evaluate(() => {
    const results = [];

    function getBestImage(block) {
      const images = Array.from(block.querySelectorAll('img'));

      for (const image of images) {
        const candidates = [
          image.currentSrc,
          image.src,
          image.getAttribute('src'),
          image.getAttribute('data-src'),
          image.getAttribute('srcset')
        ].filter(Boolean);

        for (let src of candidates) {
          src = src.split(' ')[0];

          if (!src) continue;

          if (src.startsWith('/')) {
            src = `https://www.fut.gg${src}`;
          }

          const lower = src.toLowerCase();

          if (
            lower.includes('coin') ||
            lower.includes('coins') ||
            lower.includes('currency') ||
            lower.includes('token') ||
            lower.includes('logo')
          ) {
            continue;
          }

          return src;
        }
      }

      return null;
    }

    const blocks = Array.from(document.querySelectorAll('div')).filter(div => {
      const text = div.innerText || '';
      return text.includes('CHALLENGES') && text.includes('EXPIRES');
    });

    for (const block of blocks) {
      const text = block.innerText || '';

      const lines = text
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean);

      const challengesIndex = lines.findIndex(l => l.toUpperCase() === 'CHALLENGES');
      const expiresIndex = lines.findIndex(l => l.toUpperCase() === 'EXPIRES');

      if (challengesIndex === -1 || expiresIndex === -1) continue;

      const name = lines.find(l => {
        const lower = l.toLowerCase();

        if (!l || l.length < 4) return false;
        if (lower === 'new') return false;
        if (lower === 'challenges') return false;
        if (lower === 'expires') return false;
        if (lower === 'repeatable') return false;
        if (lower === 'refreshes every') return false;
        if (lower.includes('earn ')) return false;
        if (lower.includes('mark as completed')) return false;
        if (lower.includes('view ')) return false;
        if (lower.startsWith('in ')) return false;
        if (/^\d+$/.test(l)) return false;
        if (/^\d{1,3}(\.\d{3})+$/.test(l)) return false;

        return true;
      });

      const priceMatch = text.match(/(\d+(\.\d+)?\s?[KM]|\d{1,3}(?:\.\d{3})+)/i);
      const priceText = priceMatch ? priceMatch[1] : '';

      const challenges = parseInt(lines[challengesIndex + 1], 10) || 0;
      const expires = lines[expiresIndex + 1] || '';
      const link = block.querySelector('a[href*="/sbc/"]')?.href || null;
      const image = getBestImage(block);

      if (!name || !priceText || !link) continue;

      results.push({
        name,
        priceText,
        challenges,
        expires,
        source_url: link,
        image_url: image
      });
    }

    return results;
  });

  await browser.close();

  console.log('Total bruto:', dmes.length);

  const filtered = dmes
    .map(dme => {
      const category = detectCategory(dme.name);

      return {
        id: makeId(dme.name),
        name: dme.name,
        current_price: parsePrice(dme.priceText),
        challenges: dme.challenges,
        expires_text: dme.expires,
        source_url: dme.source_url,
        image_url: dme.image_url,
        category
      };
    })
    .filter(dme =>
      isValid(dme.name) &&
      dme.current_price > 0 &&
      dme.source_url &&
      isAllowedByCategory(dme)
    );

  const unique = Array.from(new Map(filtered.map(d => [d.id, d])).values());

  console.log('Filtrados:', unique.length);

  for (const dme of unique) {
    const { data: old } = await supabase
      .from('dme_prices')
      .select('current_price')
      .eq('id', dme.id)
      .maybeSingle();

    const previousPrice = old?.current_price || dme.current_price;

    const changePercent = previousPrice
      ? Number((((dme.current_price - previousPrice) / previousPrice) * 100).toFixed(2))
      : 0;

    const volatility =
      Math.abs(changePercent) >= 15 ? 'alta' :
      Math.abs(changePercent) >= 6 ? 'media' :
      'baixa';

    const { error } = await supabase.from('dme_prices').upsert({
      id: dme.id,
      name: dme.name,
      platform: 'console',
      current_price: dme.current_price,
      previous_price: previousPrice,
      change_percent: changePercent,
      volatility,
      challenges: dme.challenges,
      expires_text: dme.expires_text,
      source_url: dme.source_url,
      image_url: dme.image_url,
      category: dme.category,
      updated_at: new Date().toISOString()
    });

    if (error) {
      console.log('Erro:', dme.name, error.message);
      continue;
    }

    console.log(`✔ ${dme.category} | ${dme.name} - ${dme.current_price}`);
  }
}

scrape().catch(error => {
  console.error('Erro geral:', error.message);
});
