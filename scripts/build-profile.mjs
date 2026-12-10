// Builds the profile: fetches public GitHub data, draws each panel as an SVG
// with charts set in characters, and writes README.md to show them.
// GitHub strips scripts and page CSS from READMEs, but an SVG shown as an
// image keeps its own fonts, styles and CSS animation, so each panel is one.
// Needs GITHUB_TOKEN (the contribution calendar is GraphQL only).
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readConfig } from './check-profile.mjs';

const WIDTH = 880;
const OUT = 'profile';

// One signal colour on a dark ground.
const colour = { void: '#131312', surface: '#1c1b1a', ink: '#eeece8', quiet: '#a5a29c', rule: '#2e2d2b', signal: '#ffa040', dotDim: '#2f2e2b', dotMid: '#8c8984' };
const config = readConfig('profile.config.json');
const DIR = '.';
const backdrop = config.header;

// Geist is proportional; 0.52 em is above its average advance for prose
// (about 0.5 em), so fitted text has room.
const sansWidth = size => size * 0.52;

// ---------------------------------------------------------------- GitHub

const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('Set GITHUB_TOKEN to build the profile');

async function github(path, init = {}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'profile-builder',
        ...init.headers,
      },
    });
    if (response.status === 202) {
      await new Promise(done => setTimeout(done, 2000));
      continue;
    }
    if (!response.ok) {
      throw new Error(`GitHub ${path}: ${response.status} ${await response.text()}`);
    }
    return response.json();
  }
  throw new Error(`GitHub ${path}: still computing after 5 attempts`);
}

async function graphql(query, variables) {
  const result = await github('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
  if (result.errors) throw new Error(JSON.stringify(result.errors));
  return result.data;
}

/**
 * Contributions per week since the account was created. GitHub serves at most
 * a year per query, so this asks once per calendar year.
 */
async function contributionHistory(username) {
  const { user } = await graphql('query($login: String!) { user(login: $login) { createdAt } }', {
    login: username,
  });
  const start = Date.UTC(...ymd(new Date(user.createdAt)));
  const today = Date.UTC(...ymd(new Date()));
  const query = `query($login: String!, $from: DateTime!, $to: DateTime!) { user(login: $login) {
    contributionsCollection(from: $from, to: $to) { contributionCalendar {
      weeks { contributionDays { contributionCount date } } } } } }`;
  const years = [];
  for (let year = new Date(start).getUTCFullYear(); year <= new Date(today).getUTCFullYear(); year += 1) {
    years.push(year);
  }
  const calendars = await Promise.all(
    years.map(year =>
      graphql(query, {
        login: username,
        from: new Date(Math.max(start, Date.UTC(year, 0, 1))).toISOString(),
        to: new Date(Math.min(today + DAY - 1, Date.UTC(year + 1, 0, 1) - 1)).toISOString(),
      })
    )
  );
  const perDay = new Map();
  for (const data of calendars) {
    for (const week of data.user.contributionsCollection.contributionCalendar.weeks) {
      for (const day of week.contributionDays) perDay.set(day.date, day.contributionCount);
    }
  }
  const weeks = new Array(Math.floor((today - start) / DAY / 7) + 1).fill(0);
  let total = 0;
  let last = start;
  for (const [date, count] of perDay) {
    const time = Date.parse(`${date}T00:00:00Z`);
    if (time < start || time > today) continue;
    weeks[Math.floor((time - start) / DAY / 7)] += count;
    total += count;
    if (count > 0) last = Math.max(last, time);
  }
  return { start, today, last, weeks, total };
}

const DAY = 86_400_000;
const WINDOW_DAYS = 120;

/**
 * Headline numbers: stars on repos the user owns, plus commits, pull requests
 * and issues over the last 365 days in any repo, public or private.
 * contributionsCollection counts commits in repos the token can see;
 * restrictedContributionsCount adds the private ones it does not itemise.
 * A CI build needs a personal token with repo read access for the private part.
 */
async function headlineStats(username) {
  const from = new Date(Date.now() - 365 * DAY).toISOString();
  // shortcut: first 100 owned repos only for stars; paginate if the account outgrows it.
  const { user, prs, issues } = await graphql(
    `query($login: String!, $from: DateTime!, $prs: String!, $issues: String!) {
      user(login: $login) {
        repositories(first: 100, ownerAffiliations: OWNER) { nodes { stargazerCount } }
        contributionsCollection(from: $from) { totalCommitContributions restrictedContributionsCount } }
      prs: search(query: $prs, type: ISSUE) { issueCount }
      issues: search(query: $issues, type: ISSUE) { issueCount } }`,
    {
      login: username,
      from,
      prs: `is:pr author:${username} created:>=${from.slice(0, 10)}`,
      issues: `is:issue author:${username} created:>=${from.slice(0, 10)}`,
    }
  );
  const { totalCommitContributions, restrictedContributionsCount } = user.contributionsCollection;
  return [
    [user.repositories.nodes.reduce((total, repo) => total + repo.stargazerCount, 0), 'stars earned'],
    [totalCommitContributions + restrictedContributionsCount, 'commits, last year'],
    [prs.issueCount, 'pull requests, last year'],
    [issues.issueCount, 'issues opened, last year'],
  ];
}

// Merged pull requests by the user in public repos they don't own.
const outsidePRs = username => `is:pr is:merged author:${username} -user:${username}`;

/**
 * Every public repo outside the user's account with a merged pull request of
 * theirs, most stars first, then by name, so the same data always gives the
 * same list.
 */
async function openSourceProjects(username) {
  const projects = new Map();
  for (let after = null; ; ) {
    const { search } = await graphql(
      `query($q: String!, $after: String) {
        search(query: $q, type: ISSUE, first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on PullRequest { repository { nameWithOwner description stargazerCount isPrivate } } } } }`,
      { q: outsidePRs(username), after }
    );
    for (const { repository: repo } of search.nodes) {
      if (repo.isPrivate) continue;
      const project = projects.get(repo.nameWithOwner) ?? { full: repo.nameWithOwner, description: repo.description ?? '', stars: repo.stargazerCount, merged: 0 };
      project.merged += 1;
      projects.set(project.full, project);
    }
    if (!search.pageInfo.hasNextPage) break;
    after = search.pageInfo.endCursor;
  }
  return [...projects.values()].sort((a, b) => b.stars - a.stars || a.full.localeCompare(b.full));
}

/** Commits per day on the default branch, from creation or the last 120 days. */
async function commitsPerDay(repo, createdAt) {
  const today = Date.UTC(...ymd(new Date()));
  const start = Math.max(Date.UTC(...ymd(new Date(createdAt))), today - (WINDOW_DAYS - 1) * DAY);
  const counts = new Array(Math.round((today - start) / DAY) + 1).fill(0);
  const since = new Date(start).toISOString();
  for (let page = 1; ; page += 1) {
    const commits = await github(`/repos/${repo}/commits?since=${since}&per_page=100&page=${page}`);
    for (const commit of commits) {
      const day = Math.floor((Date.UTC(...ymd(new Date(commit.commit.committer.date))) - start) / DAY);
      if (day >= 0 && day < counts.length) counts[day] += 1;
    }
    if (commits.length < 100) break;
  }
  return { start, end: today, counts };
}

/**
 * Commits per day over a finished project's main burst of work: the run of
 * commits with the most commits in it, where no gap exceeds 30 days. Stray
 * later pushes form their own small runs and are left out.
 */
async function commitsOfMainBurst(repo) {
  const days = [];
  for (let page = 1; ; page += 1) {
    const commits = await github(`/repos/${repo}/commits?per_page=100&page=${page}`);
    for (const commit of commits) days.push(Date.UTC(...ymd(new Date(commit.commit.committer.date))));
    if (commits.length < 100) break;
  }
  days.sort((a, b) => a - b);
  const runs = [[days[0]]];
  for (const day of days.slice(1)) {
    if (day - runs.at(-1).at(-1) > 30 * DAY) runs.push([]);
    runs.at(-1).push(day);
  }
  const burst = runs.reduce((best, run) => (run.length > best.length ? run : best));
  const start = burst[0];
  const end = burst.at(-1);
  const counts = new Array(Math.round((end - start) / DAY) + 1).fill(0);
  for (const day of burst) counts[Math.round((day - start) / DAY)] += 1;
  return { start, end, counts, finished: true };
}

function ymd(date) {
  return [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()];
}

const shortDate = time =>
  new Date(time).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
// ---------------------------------------------------------------- characters

// Every graphic sits on one grid of monospace cells and uses one ramp. Its
// two light steps draw the dithered noise field behind every chart; data uses
// three steps, one per tone, by intensity: '#' ink at the crest, '+' mid grey
// below it, '=' dim towards the baseline and in the glow above the ridge,
// where it is dithered like the field. The skyline is its own dimmer layer
// behind the data, the data characters in the quiet tone, shaded from a
// photo. Amber is attention only: the peak, and the probe that moves through
// the header's data.
const RAMP = ' .:=+#';
const SCENERY = RAMP.slice(1, 3);
const TONES = [['ink', '#', 0.72], ['dotMid', '+', 0.42], ['dotDim', '=', 0]];
const GLYPH = 7; // px, font size of chart characters
const CW = GLYPH * 0.6; // cell width, one advance
const CH = GLYPH; // cell height

// The standard 8 x 8 Bayer matrix: the field is dithered against it.
const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36,
  14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41,
  51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23,
  61, 29, 53, 21,
].map(v => (v + 0.5) / 64);
const threshold = (c, r) => BAYER[(r & 7) * 8 + (c & 7)];

/** Smooth value noise in 0..1, deterministic for a seed. */
function valueNoise(seed) {
  const hash = (x, y) => {
    let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const smooth = t => t * t * (3 - 2 * t);
  return (x, y) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const tx = smooth(x - xi);
    const ty = smooth(y - yi);
    const a = hash(xi, yi);
    const b = hash(xi + 1, yi);
    const c = hash(xi, yi + 1);
    const d = hash(xi + 1, yi + 1);
    return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
  };
}

/** The field behind a chart: sparse patches of noise, for depth. */
function field(seed) {
  const noise = valueNoise(seed);
  // Denser than 7a9ffff's field: a character's dots are smaller than its squares.
  return (c, r) => Math.max(0, 0.65 * noise(c / 26, r / 9) + 0.35 * noise(c / 7 + 40, r / 4 + 9) - 0.42) * 1.8;
}

/** A cell's deterministic pseudo-random value in 0..1. */
const cellHash = (c, r) => {
  let h = Math.imul((c * 73856093) ^ (r * 19349663), 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967295;
};

/**
 * Draws a grid of characters as one text line per tone and row. `sample`
 * gives a cell's data intensity in 0..1, or a skyline `char`; `depth`, the
 * noise field, fills what is left with dithered '.' and ':'. `layers` returns
 * the animated overlays a data cell also belongs to, as [tone, class] pairs;
 * overlays start hidden and their class's animation shows them.
 */
function charGrid({ x0, y0, cols, rows, sample, mark, layers, depth }) {
  const groups = new Map();
  const put = (key, c, r, ch) => {
    if (!groups.has(key)) groups.set(key, Array.from({ length: rows }, () => new Array(cols).fill(' ')));
    groups.get(key)[r][c] = ch;
  };
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (mark?.(c, r)) {
        put('signal|', c, r, TONES[0][1]);
        continue;
      }
      const { data = 0, char } = sample(c, r);
      const [tone, ch, from] = TONES.find(([, , from]) => data >= from);
      // Solid where it is bright; the dim fringe is dithered, so it fades.
      if (from > 0 || data > threshold(c, r)) {
        put(`${tone}|`, c, r, ch);
        for (const [tone, cls] of layers?.(c, r) ?? []) put(`${tone}|${cls}`, c, r, ch);
      } else if (char && char !== ' ') {
        put('sky|', c, r, char);
      } else if (depth && depth(c, r) > threshold(c, r)) {
        put('field|', c, r, SCENERY[depth(c, r) > 0.3 ? 1 : 0]);
      }
    }
  }
  let out = '';
  // Gaps are no-break spaces: SVG collapses runs of plain ones.
  for (const [key, lines] of groups) {
    const [tone, cls] = key.split('|');
    const overlay = cls ? ` class="${cls}" opacity="0"` : tone === 'sky' ? ' opacity="0.6"' : '';
    lines.forEach((chars, r) => {
      const line = chars.join('').trimEnd();
      const lead = line.length - line.trimStart().length;
      if (lead === line.length) return;
      out += `<text x="${+(x0 + lead * CW).toFixed(1)}" y="${y0 + r * CH + 6}"${overlay} fill="${colour[{ field: 'dotMid', sky: 'quiet' }[tone] ?? tone]}">${line.trimStart().replaceAll(' ', '\u00a0')}</text>`;
    });
  }
  return `<g font-family="Maple Mono" font-size="${GLYPH}">${out}</g>`;
}

/** A series' value at fraction t of its length, linearly interpolated. */
function at(series, t) {
  const i = Math.min(1, Math.max(0, t)) * (series.length - 1);
  const lo = Math.floor(i);
  const hi = Math.min(series.length - 1, lo + 1);
  return series[lo] + (series[hi] - series[lo]) * (i - lo);
}

function smoothSeries(series, radius) {
  return series.map((_, i) => {
    let sum = 0;
    let n = 0;
    for (let j = i - radius; j <= i + radius; j += 1) {
      if (j >= 0 && j < series.length) {
        sum += series[j];
        n += 1;
      }
    }
    return sum / n;
  });
}

// Every chart is a ridge over a zero line on the bottom row, with three rows
// clear above its highest point for the peak mark.
const ridgeRow = (level, rows) => rows - 1 - level * (rows - 4);
/**
 * A ridge cell's intensity at `level` 0..1: solid at the crest, ink where the
 * ridge is high and mid grey along quiet stretches, fading to the baseline,
 * with a glow just above.
 */
const ridgeData = (r, level, rows) => {
  const ridge = ridgeRow(level, rows);
  const crest = 0.6 + 0.35 * Math.min(1, level * 3);
  return r >= ridge ? crest - 0.6 * ((r - ridge) / (rows - ridge + 1)) : 0.8 * Math.exp(-((ridge - r) ** 2) / 1.2);
};
/** The peak mark: three cells wide, two rows tall, standing on the crest. */
const peakMark = (col, level, rows) => (c, r) => {
  const crest = Math.round(ridgeRow(level, rows));
  return Math.abs(c - col) <= 1 && r >= crest - 2 && r < crest;
};

// ---------------------------------------------------------------- SVG

const font = (family, file, weight, style = 'normal') =>
  `@font-face{font-family:'${family}';font-weight:${weight};font-style:${style};src:url(data:font/woff2;base64,${readFileSync(
    `fonts/${file}`
  ).toString('base64')}) format('woff2')}`;
const FONTS = {
  sans: font('Geist', 'geist.woff2', '100 900'),
  mono: font('Maple Mono', 'maple-mono.woff2', 400),
};

const esc = s =>
  String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

/** Cuts text to `width` px at `size` on a word boundary, given the font's advance per character. */
function fit(text, width, size) {
  const max = Math.floor(width / sansWidth(size));
  return text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '').replace(/[\s,;:(]+$/, '')}…`;
}

/** Text that fits in one line: whole, or cut to its first clause, else ellipsized. */
function firstClause(text, width, size) {
  const max = Math.floor(width / sansWidth(size));
  if (text.length <= max) return text;
  const clause = text.split(/:\s| - |\.\s/)[0];
  return clause.length <= max ? clause : fit(text, width, size);
}

/** Splits text into at most `lines` lines of `width` px, ellipsizing the last. */
function wrap(text, width, size, lines) {
  const max = Math.floor(width / sansWidth(size));
  const out = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= max) {
      line = next;
    } else {
      out.push(line);
      line = word;
    }
  }
  out.push(line);
  if (out.length > lines) {
    out.length = lines;
    out[lines - 1] = fit(`${out[lines - 1]} …`, width, size);
  }
  return out.filter(Boolean);
}

const sans = (x, y, content, { size = 14, fill = colour.ink, anchor, weight } = {}) =>
  `<text x="${x}" y="${y}" font-family="Geist" font-size="${size}" fill="${fill}"${
    anchor ? ` text-anchor="${anchor}"` : ''
  }${weight ? ` font-weight="${weight}"` : ''}>${esc(content)}</text>`;
// Type roles, all Geist; Maple Mono sets only the character grid.
// Title: names and section titles. Body: descriptions. Caption: every label,
// axis mark and fact, quiet and in sentence case.
const titleText = (x, y, content, options) => sans(x, y, content, { weight: 500, ...options });
const bodyText = sans;
const caption = (x, y, content, options) => sans(x, y, content, { size: 12, fill: colour.quiet, ...options });

const hline = (x1, x2, y) =>
  `<path d="M${x1} ${y + 0.5}H${x2}" stroke="${colour.rule}"/>`;
const vline = (x, y1, y2) =>
  `<path d="M${x + 0.5} ${y1}V${y2}" stroke="${colour.rule}"/>`;

// Header motion. The data never leaves; two overlays move over it:
// - an ink sweep, left to right, at an uneven pace;
// - a sparse amber probe, right to left, slower and later in the cycle.
const CYCLE = 11; // s, shared by both
const BANDS = 24; // column bands each steps through

function headerCss() {
  const rules = [
    '@keyframes sweep{0%,100%{opacity:0}2%{opacity:1}9%{opacity:1}17%{opacity:0}}',
    '@keyframes probe{0%,100%{opacity:0}2%{opacity:1}10%{opacity:1}16%{opacity:0}}',
  ];
  for (let i = 0; i < BANDS; i += 1) {
    const x = i / BANDS;
    const forward = 0.2 + 3 * (x + 0.05 * Math.sin(x * Math.PI * 4));
    const back = 5.2 + 4 * (1 - x) + 0.25 * Math.sin(i * 1.7);
    rules.push(`.a${i}{animation:sweep ${CYCLE}s linear ${forward.toFixed(2)}s infinite}`);
    rules.push(`.b${i}{animation:probe ${CYCLE}s linear ${back.toFixed(2)}s infinite}`);
  }
  rules.push('@media (prefers-reduced-motion:reduce){text{animation:none!important}}');
  return rules.join('');
}

/** An SVG image holding one or more framed panels, shown `shown` px wide (its drawn width by default). */
function svg(width, height, title, fonts, css, body, shown = width) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${shown}" height="${+((height * shown) / width).toFixed(2)}" viewBox="0 0 ${width} ${height}" role="img"><title>${esc(
    title
  )}</title><style>${fonts.map(f => FONTS[f]).join('')}${css}</style>${body}</svg>`;
}

/** A panel at (x, y): void ground and one rule frame. */
const framed = (x, y, width, height, body) =>
  `<g transform="translate(${x} ${y})"><rect width="${width}" height="${height}" fill="${colour.void}"/>${body}<rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" fill="none" stroke="${colour.rule}"/></g>`;

// ---------------------------------------------------------------- panels

// Spacing: 16 px padding, a 36 px title bar, 44 px rows, 8 px between rows of cards. A chart
// runs edge to edge, 8 px under the bar, with its axis captions below it.
// The README shows images at their own width (max-width 100 %), not
// stretched. On desktop every panel is COLUMN wide, a safety margin under
// GitHub's README column (about 846 px); the header is drawn at WIDTH and
// shown at COLUMN so its skyline keeps every column. Cards are half a column
// each, one image and one link per card: two fit side by side, and in a
// narrower column, as on phones, they wrap to one per row on their own.
// The other panels also have a NARROW version, swapped in on phones by a
// <picture> width query: stats two by two, list rows on two lines.
const COLUMN = 820;
const NARROW = 360;
const PAD = 16;
const BAR = 36;
const ROW = 44;
const CARD_GAP = 8;
const AXIS = 28;

/** The title bar every titled panel opens with: title left, caption right, and an optional caption after the title. */
const bar = (width, title, note = '', marker = '') =>
  `<rect width="${width}" height="${BAR}" fill="${colour.surface}"/>${titleText(PAD, 23, title)}${
    marker ? caption(PAD + sansWidth(14) * title.length + 8, 23, marker) : ''
  }${note ? caption(width - PAD, 23, note, { anchor: 'end' }) : ''}${hline(0, width, BAR)}`;

const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
/** A repo's name, with its upstream's owner when it is a fork under the same name: someone else's project. */
const repoName = repo => (repo.source?.name === repo.name ? repo.source.full_name : repo.name);
/** Stars, from a thousand on to three figures: 1.19k, 16.8k, 168k. */
const stars = n => (n < 1000 ? plural(n, 'star') : `${+(n / 1000).toPrecision(3)}k stars`);

// Skylines are rows of the data characters, the bottom row standing on the
// chart's zero line, made from photos by scripts/photo-skyline.py.
const skyline = name => {
  try {
    return readFileSync(`skylines/${name}.txt`, 'utf8').trimEnd().split('\n');
  } catch {
    throw new Error(`Unknown header "${name}"; run scripts/photo-skyline.py for skylines/${name}.jpg`);
  }
};

function header(config, history, stats, backdrop, width) {
  const { profile, username } = config;
  const narrow = width < WIDTH;
  const ROWS = 16;
  const CHART = 8 + ROWS * CH + AXIS;
  const INFO = 128;
  const STAT = 96; // one row of stats
  const perRow = narrow ? 2 : stats.length;
  const height = BAR + CHART + INFO + STAT * Math.ceil(stats.length / perRow);
  const peakWeek = Math.max(...history.weeks);
  const since = new Date(history.start).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  const note = `${plural(history.total, 'contribution')} since ${since}`;
  let body = bar(width, `@${username}`, narrow ? note : `${note}, peak ${peakWeek} a week`);

  // Contributions per week since the account began, as a ridge in front of a
  // skyline. The square root keeps quiet weeks visible.
  const series = smoothSeries(history.weeks, 1).map(Math.sqrt);
  const peak = Math.max(...series, 1);
  const cols = Math.floor(width / CW);
  const level = c => at(series, c / (cols - 1)) / peak;
  const sky = skyline(backdrop); // narrow: its left part, the Olympiaturm and the Frauenkirche
  const peakCol = Math.round((history.weeks.indexOf(peakWeek) / Math.max(1, history.weeks.length - 1)) * (cols - 1));
  body += charGrid({
    x0: 0,
    y0: BAR + 8,
    cols,
    rows: ROWS,
    depth: field(7),
    layers: (c, r) => {
      const band = Math.floor((c / cols) * BANDS);
      return cellHash(c, r) < 0.55 ? [['ink', `a${band}`], ['signal', `b${band}`]] : [['ink', `a${band}`]];
    },
    mark: peakMark(peakCol, level(peakCol), ROWS),
    // The crest is always ink, so the line reads in front of the skyline even
    // along quiet stretches; the fill below stays mid grey at most. The
    // skyline stands behind, on the zero line.
    sample: (c, r) => {
      // The rows the crest crosses in this column, so steep weeks stay joined.
      const ys = [c - 0.5, c, c + 0.5].map(x => Math.ceil(ridgeRow(level(x), ROWS)));
      const onCrest = r >= Math.min(...ys) && r <= Math.max(...ys);
      const data = onCrest ? 0.95 : Math.min(0.7, ridgeData(r, level(c), ROWS));
      return { data, char: sky[sky.length - ROWS + 1 + r]?.[c] };
    },
  });
  // Axis: each year at its January.
  const span = history.today - history.start;
  const axisY = BAR + 8 + ROWS * CH + 18;
  for (let year = new Date(history.start).getUTCFullYear() + 1; year <= new Date(history.today).getUTCFullYear(); year += 1) {
    body += caption(Math.round(((Date.UTC(year, 0, 1) - history.start) / span) * width), axisY, String(year));
  }
  const y0 = BAR + CHART;
  body += hline(0, width, y0);

  // Who: the name, then what the owner does; on phones smaller, on two lines.
  body += `<text x="${PAD - 2}" y="${y0 + (narrow ? 56 : 66)}" font-family="Geist" font-weight="460" font-size="${narrow ? 36 : 54}" letter-spacing="-0.035em" fill="${colour.ink}">${esc(
    profile.name
  )}</text>`;
  if (narrow) {
    wrap(profile.intro, width - 2 * PAD, 15, 2).forEach((line, i) => (body += bodyText(PAD, y0 + 86 + i * 21, line, { size: 15 })));
  } else {
    body += bodyText(PAD, y0 + 100, fit(profile.intro, width - 2 * PAD, 17), { size: 17 });
  }

  // Stats: equal columns, a figure over its caption; on phones two by two.
  const y1 = y0 + INFO;
  const colWidth = width / perRow;
  stats.forEach(([value, label], i) => {
    const x = Math.round((i % perRow) * colWidth);
    const y = y1 + Math.floor(i / perRow) * STAT;
    if (i % perRow === 0) body += hline(0, width, y);
    else body += vline(x, y, y + STAT);
    body += `<text x="${x + PAD - 1}" y="${y + 50}" font-family="Geist" font-weight="460" font-size="32" letter-spacing="-0.03em" fill="${colour.ink}">${value.toLocaleString('en-US')}</text>`;
    body += caption(x + PAD, y + 74, label);
  });

  const title = `${profile.name} (@${username}). ${profile.intro} ${stats.map(([v, l]) => `${v} ${l}`).join('; ')}.`;
  return svg(width, height, title, ['sans', 'mono'], headerCss(), framed(0, 0, width, height, body), narrow ? width : COLUMN);
}

/** A project card, `width` wide. */
function card(repo, activity, width) {
  const ROWS = 18;
  const FIGURE = 8 + ROWS * CH + AXIS;
  const FOOT = 96;
  const height = BAR + FIGURE + FOOT;
  const total = activity.counts.reduce((a, b) => a + b, 0);
  let body = bar(width, repoName(repo), `${plural(total, 'commit')}, peak ${Math.max(...activity.counts)} a day`, activity.finished ? 'archived' : '');

  // Commits per day as a ridge; amber marks the busiest day.
  const series = smoothSeries(activity.counts, 1);
  const peak = Math.max(...series);
  const peakDay = activity.counts.indexOf(Math.max(...activity.counts));
  const cols = Math.floor(width / CW);
  const level = c => (peak > 0 ? at(series, c / (cols - 1)) / peak : 0);
  const peakCol = Math.round((peakDay / Math.max(1, activity.counts.length - 1)) * (cols - 1));
  body += charGrid({
    x0: 0,
    y0: BAR + 8,
    cols,
    rows: ROWS,
    depth: field(11 + repo.id % 97),
    sample: (c, r) => ({ data: ridgeData(r, level(c), ROWS) }),
    mark: peakMark(peakCol, level(peakCol), ROWS),
  });
  const axisY = BAR + 8 + ROWS * CH + 18;
  const startYear = activity.finished ? `, ${new Date(activity.start).getUTCFullYear()}` : '';
  body += caption(PAD, axisY, `${shortDate(activity.start)}${startYear}`);
  body += caption(width - PAD, axisY, activity.finished ? `${shortDate(activity.end)}, ${new Date(activity.end).getUTCFullYear()}` : 'today', {
    anchor: 'end',
  });
  const y0 = BAR + FIGURE;
  body += hline(0, width, y0);

  // Footer: description, language, stars and last push.
  wrap(repo.description ?? '', width - 2 * PAD, 14, 2).forEach((line, i) => {
    body += bodyText(PAD, y0 + 28 + i * 20, line);
  });
  body += caption(PAD, y0 + 78, repo.language);
  body += caption(width - PAD, y0 + 78, repoFacts(repo, activity.finished), { anchor: 'end' });

  // Room under every card, the gap to the row below once cards wrap.
  const title = `${repoName(repo)}: ${repo.description ?? ''}`;
  return svg(width, height + CARD_GAP, title, ['sans', 'mono'], '', framed(0, 0, width, height, body));
}

/** Stars, only when there are some, and the last push unless the project is finished. */
const repoFacts = (repo, finished) =>
  [repo.stargazers_count > 0 && stars(repo.stargazers_count), !finished && `pushed ${shortDate(repo.pushed_at)}`]
    .filter(Boolean)
    .join(', ');

/**
 * A titled list: a row per item, name left, its text, captions in two right
 * columns. On phones a row takes two lines: name and captions, then the text.
 */
function list(title, rows, alt, width) {
  const narrow = width < COLUMN;
  const rowHeight = narrow ? 64 : ROW;
  const height = BAR + rowHeight * rows.length;
  let body = bar(width, title);
  rows.forEach(({ name, text, middle, right }, i) => {
    const y = BAR + i * rowHeight;
    if (i > 0) body += hline(0, width, y);
    if (narrow) {
      const facts = [middle, right].filter(Boolean).join(', ');
      body += titleText(PAD, y + 26, fit(name, width - 2 * PAD - sansWidth(12) * facts.length - 12, 14));
      body += caption(width - PAD, y + 26, facts, { anchor: 'end' });
      if (text) body += bodyText(PAD, y + 48, fit(text, width - 2 * PAD, 14), { fill: colour.quiet });
    } else {
      body += titleText(PAD, y + 27, fit(name, 220, 14));
      if (text) body += bodyText(250, y + 27, firstClause(text, 370, 14), { fill: colour.quiet });
      body += caption(640, y + 27, middle);
      body += caption(width - PAD, y + 27, right, { anchor: 'end' });
    }
  });
  return svg(width, height, alt, ['sans'], '', framed(0, 0, width, height, body));
}

/** Outside projects: what they are, stars, and how many of the owner's pull requests were merged. */
const openSource = (projects, width) =>
  list(
    'Open source',
    projects.map(p => ({
      name: p.full,
      text: p.description,
      middle: stars(p.stars),
      right: `${p.merged} merged ${p.merged === 1 ? 'PR' : 'PRs'}`,
    })),
    openSourceAlt(projects),
    width
  );

const openSourceAlt = projects =>
  `Open source: ${projects.map(p => `${p.full}, ${p.merged} merged pull ${p.merged === 1 ? 'request' : 'requests'}`).join('; ')}`;

/** A link as one row: label left, an arrow right. */
function linkRow(link, width) {
  const ax = width - PAD - 9;
  let body = titleText(PAD, 27, link.label);
  // ↗ drawn, since the font's Latin subset has no arrows.
  body += `<path d="M${ax} 27L${ax + 9} 18M${ax + 2} 18H${ax + 9}V25" stroke="${colour.quiet}" fill="none" stroke-width="1.4"/>`;
  return svg(width, ROW, link.label, ['sans'], '', framed(0, 0, width, ROW, body));
}

// ---------------------------------------------------------------- build

mkdirSync(`${DIR}/${OUT}`, { recursive: true });

// GitHub leaves language null for some repos; the top of /languages fills it.
const repoData = async full => {
  const repo = await github(`/repos/${full}`);
  if (repo.private) throw new Error(`${full} is private; remove it from featured`);
  repo.language ??= Object.keys(await github(`/repos/${full}/languages`))[0] ?? '';
  return repo;
};
const [history, stats, featured, outside] = await Promise.all([
  contributionHistory(config.username),
  headlineStats(config.username),
  Promise.all(
    config.featured.map(async full => {
      const repo = await repoData(full);
      const finished = config.finished?.includes(full);
      return { repo, activity: await (finished ? commitsOfMainBurst(full) : commitsPerDay(full, repo.created_at)) };
    })
  ),
  openSourceProjects(config.username),
]);

const written = {};
const write = (file, content) => {
  writeFileSync(`${DIR}/${OUT}/${file}`, content);
  written[file] = createHash('sha256').update(content).digest('hex').slice(0, 10);
};

// Each panel as name.svg for desktop and name-narrow.svg for phones.
const both = (name, draw, width = COLUMN) => {
  write(`${name}.svg`, draw(width));
  write(`${name}-narrow.svg`, draw(NARROW));
};
both('header', width => header(config, history, stats, backdrop, width), WIDTH);
featured.forEach(({ repo, activity }, i) => write(`card-${i + 1}.svg`, card(repo, activity, COLUMN / 2)));
if (outside.length > 0) both('open-source', width => openSource(outside, width));
config.links.forEach((link, i) => both(`link-${i + 1}`, width => linkRow(link, width)));
// Panels the config no longer asks for, such as a removed link.
for (const file of readdirSync(`${DIR}/${OUT}`)) {
  if (file.endsWith('.svg') && !(file in written)) rmSync(`${DIR}/${OUT}/${file}`);
}

const src = file => `./${OUT}/${file}?v=${written[file]}`;
// A panel at its own width, swapped for its narrow version on phones.
const panel = (name, alt) =>
  `<picture><source media="(max-width: 600px)" srcset="${src(`${name}-narrow.svg`)}"><img src="${src(`${name}.svg`)}" alt="${esc(alt)}"></picture>`;
// Blocks are centred, so panels and card rows share their edges.
const centred = html => `<p align="center">${html}</p>`;
const readme = [
  '<!-- Generated by scripts/build-profile.mjs from profile.config.json. Edit those, not this file. -->',
  // GitHub links a bare <img> to its own file; inside <picture> it doesn't,
  // so the header isn't a link.
  centred(panel('header', `${config.profile.name} (@${config.username}). ${config.profile.intro}`)),
  '',
  // One linked image per card, with nothing between the links of a row so two
  // sit side by side; a narrower column wraps them to one per row.
  centred(
    featured
      .map(({ repo }, i) => `<a href="${repo.html_url}"><img src="${src(`card-${i + 1}.svg`)}" alt="${esc(`${repoName(repo)}: ${repo.description ?? ''}`)}"></a>`)
      .join('')
  ),
  '',
  ...(outside.length > 0
    ? [centred(`<a href="https://github.com/search?type=pullrequests&q=${encodeURIComponent(outsidePRs(config.username))}">${panel('open-source', openSourceAlt(outside))}</a>`), '']
    : []),
  ...(config.links.length > 0
    ? [centred(config.links.map((link, i) => `<a href="${link.url}">${panel(`link-${i + 1}`, link.label)}</a>`).join('<br>')), '']
    : []),
  '<p align="center"><sub>Layout inspired by <a href="https://github.com/Sequela02/Sequela02">Sequela02\'s profile</a>.</sub></p>',
  '',
].join('\n');
writeFileSync(`${DIR}/README.md`, readme);
// preview.html: the README framed as GitHub shows it: each block a paragraph,
// with GitHub's type and paragraph spacing, images on the text baseline, and
// on phones GitHub's narrower padding, where the <picture> sources swap in.
const preview = readme
  .slice(readme.indexOf('\n') + 1)
  .trim()
  .split('\n\n')
  .map(block => (block.startsWith('<p') ? block : `<p>${block}</p>`))
  .join('\n');
writeFileSync(
  `${DIR}/preview.html`,
  `<!doctype html><meta charset=utf-8><title>Profile preview</title><style>body{background:#0d1117;margin:0;padding:32px;font-family:sans-serif}.box{max-width:846px;margin:auto;border:1px solid #30363d;border-radius:6px;padding:24px}.box{font-size:16px;line-height:1.5}.box p{margin:0 0 16px}.box img{max-width:100%;box-sizing:content-box}.h{color:#e6edf3;font-size:14px;margin-bottom:16px}@media (max-width:600px){body{padding:16px}.box{padding:16px}}</style><div class=box><div class=h>${config.username} / README.md</div>\n${preview}\n</div>\n`
);
console.log(`Built ${DIR}/README.md, preview.html and ${Object.keys(written).length} SVGs (${backdrop})`);
