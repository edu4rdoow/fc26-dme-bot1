import 'dotenv/config';
import puppeteer from 'puppeteer';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const ALLOWED_CATEGORIES = ['Icons', 'Players', 'Upgrades'];

function parsePrice(text) {
  if (!text) return 0;
  const clean = text.replace(/\./g, '').replace(/,/g, '').replace(/[^\d]/g, '');
  return parseInt(clean, 10) || 0;
}

function makeId(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function isBadName(name) {
  if (!name) return true;
  const n = name.toLowerCase().trim();

  const exactBlocked = [
    'cam', 'st', 'cb', 'cm', 'cdm', 'lb', 'rb', 'lw', 'rw', 'gk',
    'challenges', 'expires', 'repeatable', 'refreshes', 'fut.gg', 'fut'
  ];

  if (exactBlocked.includes(n)) return true;
  if (n.startsWith('in ')) return true;
  if (n.includes('gold')) return true;
  if (n.includes('silver')) return true;
  if (n.includes('bronze')) return true;

  return false;
}

function detectCategory(text, name) {
  const full = `${text} ${name}`.toLowerCase();

  if (full.includes('icon')) return 'Icons';

  if (
    full.includes('upgrade') ||
    full.includes('player pick') ||
    full.includes('crafting')
  ) {
    return 'Upgrades';
  }

  return 'Players';
}

function isAllowedByCategory(dme) {
  if (!ALLOWED_CATEGORIES.includes(dme.category)) return false;

  const name = dme.name.toLowerCase();

  if (dme.category === 'Icons') return true;
  if (dme.category === 'Players') return true;

  if (dme.category === 'Upgrades') {
    return name.includes('player pick') || name.includes('icon');
  }

  return false;
}

async function scrape() {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();

  await page.goto('https://www.fut.gg/sbc/', {
    waitUntil: 'networkidle2',
    timeout: 60000
  });

  await new Promise(resolve => setTimeout(resolve, 5000));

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

      const priceMatch = text.match(/(\d{1,3}(?:\.\d{3})+|\d{4,})/);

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

      const challenges = parseInt(lines[challengesIndex + 1], 10) || null;
      const expires = lines[expiresIndex + 1] || null;
      const link = block.querySelector('a[href*="/sbc/"]')?.href || null;
      const image = getBestImage(block);

      if (!name || !priceMatch || !link) continue;

      results.push({
        name,
        priceText: priceMatch[1],
        challenges,
        expires,
        source_url: link,
        image_url: image,
        fullText: text
      });
    }

    return results;
  });

  await browser.close();

  const clean = dmes
    .map(dme => {
      const category = detectCategory(dme.fullText, dme.name);

      return {
        id: makeId(dme.name),
        name: dme.name,
        price: parsePrice(dme.priceText),
        challenges: dme.challenges,
        expires_text: dme.expires,
        source_url: dme.source_url,
        image_url: dme.image_url,
        category
      };
    })
    .filter(dme =>
      !isBadName(dme.name) &&
      dme.price &&
      dme.source_url &&
      isAllowedByCategory(dme)
    );

  return Array.from(new Map(clean.map(d => [d.id, d])).values());
}

async function main() {
  console.log('Buscando DMEs: Icons todos, Players todos, Upgrades filtrados...');

  const dmes = await scrape();

  console.log(`Encontrados: ${dmes.length}`);

  for (const dme of dmes) {
    const { data: old } = await supabase
      .from('dme_prices')
      .select('current_price')
      .eq('id', dme.id)
      .maybeSingle();

    const previousPrice = old?.current_price || dme.price;

    const changePercent = previousPrice
      ? Number((((dme.price - previousPrice) / previousPrice) * 100).toFixed(2))
      : 0;

    const volatility =
      Math.abs(changePercent) >= 15 ? 'alta' :
      Math.abs(changePercent) >= 6 ? 'media' :
      'baixa';

    const { error } = await supabase.from('dme_prices').upsert({
      id: dme.id,
      name: dme.name,
      platform: 'console',
      current_price: dme.price,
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

    console.log(`✔ ${dme.category} | ${dme.name} - ${dme.price}`);
  }
}

main().catch(error => {
  console.error('Erro geral:', error.message);
});
