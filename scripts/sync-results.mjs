// D1 Pronos — Encodage automatique des résultats depuis sportkipik.be
//
// Lancé par .github/workflows/sync-results.yml (GitHub Actions, plusieurs fois
// par jour). Pour chaque match déjà joué (date <= aujourd'hui) qui n'a pas
// encore de résultat, cherche le compte rendu sur sportkipik.be (rubrique
// Division 1), lit le tableau du match (score + essais) et encode le résultat
// exactement comme le bouton "Résultat" de l'Administration
// (seasonService.finalizeMatch) : { winner, bonusHome, bonusAway, closeMargin }
// + status 'termine'. Les points et les classements se recalculent tout seuls
// à l'affichage — rien d'autre à écrire.
//
// Ne touche JAMAIS à un match qui a déjà un résultat (un encodage manuel reste
// prioritaire). En cas de doute (match introuvable, tableau illisible), il ne
// fait rien et le note dans le résumé du run.
//
// Variables d'environnement :
//   SUPABASE_URL               (sinon lue dans data/supabaseConfig.js)
//   SUPABASE_SERVICE_ROLE_KEY  secret GitHub — obligatoire sauf en DRY_RUN
//   DRY_RUN=1                  affiche ce qui serait encodé, n'écrit rien
//   TODAY=YYYY-MM-DD           pour tester sur une autre date

import { readFileSync, appendFileSync } from 'node:fs';

const SECTION_URL = 'https://www.sportkipik.be/-division-1-';
const BASE = 'https://www.sportkipik.be/';
const MAX_ARTICLES = 15;
const DRY_RUN = process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
const CLOSE_LOSS_MARGIN = 7; // data/config.js points.closeLossMargin
const TRY_BONUS_THRESHOLD = 4; // data/config.js points.tryBonusThreshold

const cfg = readFileSync(new URL('../data/supabaseConfig.js', import.meta.url), 'utf8');
const SUPABASE_URL = process.env.SUPABASE_URL || cfg.match(/url:\s*'([^']+)'/)[1];
const PUBLIC_KEY = cfg.match(/publishableKey:\s*'([^']+)'/)[1];
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const summary = [];
const log = (line) => { console.log(line); summary.push(line); };

// ── Utilitaires ──────────────────────────────────────────────────────────
const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const stripTags = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const MONTHS = { janvier: 1, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, aout: 8, septembre: 9, octobre: 10, novembre: 11, decembre: 12 };

function brusselsToday() {
  if (process.env.TODAY) return process.env.TODAY;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(new Date());
}

async function getText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (D1 Pronos results sync)' } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.text();
}

async function supabase(path, { method = 'GET', body } = {}) {
  const key = SERVICE_KEY || PUBLIC_KEY;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${path} → ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// ── Lecture de sportkipik ────────────────────────────────────────────────
// Date d'un article : <span class="article_date ...">mardi 15 décembre 2026</span>
function parseArticleDate(html) {
  const m = html.match(/class="article_date[^"]*"[^>]*>([^<]+)</);
  if (!m) return null;
  const d = norm(m[1]).match(/(\d{1,2})(?:er)?([a-z]+?)(\d{4})$/);
  if (!d || !MONTHS[d[2]]) return null;
  return `${d[3]}-${String(MONTHS[d[2]]).padStart(2, '0')}-${d[1].padStart(2, '0')}`;
}

// Un tableau par match : <th class="team_name ...">La Hulpe<br>6</th>, puis la
// ligne <tr class="stat tries"> avec les essais de chaque côté.
function parseMatchTables(html) {
  const out = [];
  for (const t of html.match(/<table[\s\S]*?<\/table>/g) || []) {
    if (!/class="stat tries"/.test(t)) continue;
    const teams = [...t.matchAll(/<th[^>]*class="[^"]*team_name[^"]*"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1]);
    const triesRow = t.match(/<tr class="stat tries">([\s\S]*?)<\/tr>/);
    if (teams.length !== 2 || !triesRow) continue;
    const side = teams.map((cell) => {
      const [name, score] = cell.split(/<br\s*\/?>/i).map(stripTags);
      return { name, score: Number(score) };
    });
    const tries = [...triesRow[1].matchAll(/class="[^"]*stat_value[^"]*"[^>]*>\s*(\d+)\s*</g)].map((m) => Number(m[1]));
    if (side.some((s) => !s.name || !Number.isInteger(s.score)) || tries.length !== 2) continue;
    out.push({ left: { ...side[0], tries: tries[0] }, right: { ...side[1], tries: tries[1] } });
  }
  return out;
}

async function loadArticles() {
  const html = await getText(SECTION_URL);
  const hrefs = [];
  for (const m of html.matchAll(/class="article[^"]*"[\s\S]{0,600}?href="([^"#]+)"/g)) {
    const href = m[1].replace(BASE, '');
    if (!/^[a-z0-9][a-z0-9-]+$/i.test(href)) continue; // slug d'article (pas rubrique, auteur, image)
    const url = BASE + href;
    if (!hrefs.includes(url)) hrefs.push(url);
  }
  const articles = [];
  for (const url of hrefs.slice(0, MAX_ARTICLES)) {
    try {
      const page = await getText(url);
      const date = parseArticleDate(page);
      const tables = parseMatchTables(page);
      if (date && tables.length) articles.push({ url, date, tables });
    } catch (e) {
      console.warn(`Article ignoré (${url}) : ${e.message}`);
    }
  }
  return articles;
}

// ── Main ─────────────────────────────────────────────────────────────────
async function main() {
  if (!SERVICE_KEY && !DRY_RUN) throw new Error('SUPABASE_SERVICE_ROLE_KEY manquant (secret GitHub).');
  const today = brusselsToday();
  log(`### Synchro résultats D1 — ${today}${DRY_RUN ? ' (DRY RUN, rien n\'est écrit)' : ''}`);

  const [teams, matches] = await Promise.all([
    supabase('teams?select=id,name'),
    supabase('matches?select=*&order=matchday,date'),
  ]);
  const pending = matches.filter((m) => m.status !== 'termine' && !m.result
    && m.home_team_id && m.away_team_id && m.date && m.date <= today);
  if (!pending.length) { log('Aucun match joué en attente de résultat.'); return; }
  log(`${pending.length} match(s) en attente : ${pending.map((m) => `J${m.matchday} ${m.home_team_id}-${m.away_team_id}`).join(', ')}`);

  // Nom affiché sur sportkipik → id d'équipe (nom en base, id, ou alias).
  const ALIASES = { kituro: 'kituro', royalkituro: 'kituro', boitsfort: 'boitsfort', rbrc: 'boitsfort', lahulpe: 'lahulpe', rclahulpe: 'lahulpe', roc: 'roc', rugbyolympicclub: 'roc' };
  const teamIdFor = (name) => {
    const n = norm(name);
    const t = teams.find((x) => norm(x.name) === n || norm(x.id) === n);
    return t ? t.id : (ALIASES[n] || null);
  };

  const articles = (await loadArticles()).sort((a, b) => a.date.localeCompare(b.date));
  log(`${articles.length} compte(s) rendu(s) lus sur sportkipik.be.`);

  let written = 0;
  for (const match of pending) {
    let found = null;
    for (const art of articles) {
      if (art.date < match.date) continue; // compte rendu antérieur = match aller, pas celui-ci
      for (const tb of art.tables) {
        const ids = [teamIdFor(tb.left.name), teamIdFor(tb.right.name)];
        if (ids.includes(match.home_team_id) && ids.includes(match.away_team_id) && ids[0] !== ids[1]) {
          const home = ids[0] === match.home_team_id ? tb.left : tb.right;
          const away = ids[0] === match.home_team_id ? tb.right : tb.left;
          found = { home, away, url: art.url };
          break;
        }
      }
      if (found) break;
    }
    const label = `J${match.matchday} ${match.home_team_id}–${match.away_team_id} (${match.date})`;
    if (!found) { log(`- ${label} : pas encore de compte rendu trouvé.`); continue; }

    const { home, away } = found;
    const winner = home.score > away.score ? 'home' : home.score < away.score ? 'away' : 'draw';
    const result = {
      winner,
      bonusHome: home.tries >= TRY_BONUS_THRESHOLD,
      bonusAway: away.tries >= TRY_BONUS_THRESHOLD,
      closeMargin: winner !== 'draw' && Math.abs(home.score - away.score) <= CLOSE_LOSS_MARGIN,
    };
    const desc = `${home.name} ${home.score} (${home.tries} essais) – ${away.name} ${away.score} (${away.tries} essais) → ${JSON.stringify(result)} — ${found.url}`;
    if (DRY_RUN) { log(`- ${label} : SERAIT encodé : ${desc}`); continue; }

    // Garde-fou : n'écrit que si le match n'a toujours pas de résultat.
    const updated = await supabase(`matches?id=eq.${encodeURIComponent(match.id)}&result=is.null`, {
      method: 'PATCH', body: { result, status: 'termine' },
    });
    if (updated && updated.length) { written++; log(`- ${label} : ✅ encodé : ${desc}`); }
    else log(`- ${label} : déjà encodé entre-temps, ignoré.`);
  }
  log(`${written} résultat(s) encodé(s).`);
}

main()
  .catch((e) => { log(`❌ Erreur : ${e.message}`); process.exitCode = 1; })
  .finally(() => {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  });
