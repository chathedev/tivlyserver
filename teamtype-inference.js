'use strict';

const DEFAULT_TEAM_TYPE = 'Okänt lag';

const RAW_SERIES_RULES = [
  {
    teamType: 'Dam/utv',
    keywords: ['dam 2', 'dam2', 'dam utv', 'dam-utv', 'dam utveckling', 'utveckling', 'utv', 'division 2 dam'],
  },
  {
    teamType: 'Dam A-lag',
    keywords: ['dam 1', 'damelit', 'dam norr', 'damserie', 'dam', 'damer'],
  },
  {
    teamType: 'A-lag Herrar',
    keywords: ['herr 1', 'herr 2', 'herr 3', 'division 2 herr', 'division 3 herr', 'herr', 'herrar'],
  },
  {
    teamType: 'F19-Senior',
    keywords: ['f19', 'junior', 'juniorer', 'usm f19'],
  },
  {
    teamType: 'Flickor 16 (F09)',
    keywords: ['f16', 'usm f16', 'flickor 16', 'f16 mitt'],
  },
  {
    teamType: 'F-13 (2012)',
    keywords: ['f14', 'f13 (2012)', '2009:2012', 'f-14'],
  },
  {
    teamType: 'F-13',
    keywords: ['f12', 'flickor 12', 'f12 mitt', 'f-12'],
  },
  {
    teamType: 'F-11',
    keywords: ['f11', 'flickor 11'],
  },
  {
    teamType: 'F-10',
    keywords: ['f10', 'flickor 10'],
  },
  {
    teamType: 'P19',
    keywords: ['p19', 'usm p19'],
  },
  {
    teamType: 'P16 (09/10)',
    keywords: ['p16', 'pojkar 16', 'p16 mitt', 'u16 pojkar', '16 pojkar'],
  },
  {
    teamType: 'P-13',
    keywords: ['p13', 'p12', 'pojkar 12', 'pojkar 13', 'u13 pojkar', 'u12 pojkar'],
  },
  {
    teamType: 'P-11',
    keywords: ['p11', 'p14', 'pojkar 11', 'pojkar 14', 'u11'],
  },
];

const RAW_TEAM_RULES = [
  { teamType: 'Dam/utv', keywords: ['dam 2', 'dam2', 'utv', 'utveckling'] },
  { teamType: 'Dam A-lag', keywords: ['dam', 'damer'] },
  { teamType: 'A-lag Herrar', keywords: ['herr', 'herrar'] },
  { teamType: 'F19-Senior', keywords: ['f19', 'junior'] },
  { teamType: 'Flickor 16 (F09)', keywords: ['f16', '2009', '09'] },
  { teamType: 'F-13 (2012)', keywords: ['f13', '2012'] },
  { teamType: 'F-13', keywords: ['2013'] },
  { teamType: 'P16 (09/10)', keywords: ['p16', '2010'] },
  { teamType: 'P-13', keywords: ['p13', '2013'] },
  { teamType: 'P-11', keywords: ['p11', '2011'] },
];

const SERIES_RULES = buildRules(RAW_SERIES_RULES);
const TEAM_RULES = buildRules(RAW_TEAM_RULES);

function normalize(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function compact(value) {
  return normalize(value).replace(/[^a-z0-9]+/g, '');
}

function normalizeKeyword(keyword) {
  if (keyword instanceof RegExp) {
    return keyword;
  }
  return normalize(keyword);
}

function buildRules(rawRules) {
  return rawRules.map((rule) => ({
    teamType: rule.teamType,
    keywords: rule.keywords.map(normalizeKeyword),
  }));
}

function matchRule(text, rules) {
  if (!text) return null;

  const normalizedText = normalize(text);
  const compactText = normalizedText.replace(/[^a-z0-9]+/g, '');

  for (const rule of rules) {
    for (const keyword of rule.keywords) {
      if (keyword instanceof RegExp) {
        if (keyword.test(normalizedText) || keyword.test(compactText)) {
          return rule.teamType;
        }
      } else {
        const compactKeyword = keyword.replace(/[^a-z0-9]+/g, '');
        if (
          (keyword && normalizedText.includes(keyword)) ||
          (compactKeyword && compactText.includes(compactKeyword))
        ) {
          return rule.teamType;
        }
      }
    }
  }

  return null;
}

function legacyInfer(series, homeName, awayName, isHome) {
  if (!series) return DEFAULT_TEAM_TYPE;

  const s = normalize(series);
  const ourTeam = isHome ? homeName : awayName;
  const yearMatch = String(series).match(/(\d{4})/);
  const birthYear = yearMatch ? yearMatch[1] : null;

  if (/f[-\s]?10|flickor.*10/.test(s)) {
    return 'F-10';
  }
  if (/f[-\s]?11|flickor.*11/.test(s)) {
    return 'F-11';
  }
  if (/f[-\s]?12|flickor.*12/.test(s)) {
    return 'F-13';
  }
  if (/f[-\s]?14|flickor.*14|usm f14/.test(s)) {
    return 'F-13 (2012)';
  }
  if (/f[-\s]?16|flickor.*16/.test(s)) {
    return 'Flickor 16 (F09)';
  }
  if (/f[-\s]?19|flickor.*19/.test(s)) {
    return 'F19-Senior';
  }

  if (/p[-\s]?12|pojkar.*12/.test(s)) {
    return 'P-13';
  }
  if (/p[-\s]?14|pojkar.*14/.test(s)) {
    return 'P-11';
  }
  if (/p[-\s]?16|pojkar.*16/.test(s)) {
    return 'P16 (09/10)';
  }
  if (/p[-\s]?19|pojkar.*19/.test(s)) {
    return 'P19';
  }

  if (s.includes('herr')) {
    return 'A-lag Herrar';
  }

  if (s.includes('dam') || s.includes('damer')) {
    if (s.includes('dam 2') || s.includes('dam2') || s.includes('utveckling') || s.includes('utv')) {
      return 'Dam/utv';
    }
    return 'Dam A-lag';
  }

  if (ourTeam) {
    const teamLower = normalize(ourTeam);
    if (teamLower.includes('2012') || teamLower.includes('f13') || teamLower.includes('f 13')) return 'F-13 (2012)';
    if (teamLower.includes('2013') || teamLower.includes('p13') || teamLower.includes('p 13')) return 'P-13';
    if (teamLower.includes('2011') || teamLower.includes('p11') || teamLower.includes('p 11')) return 'P-11';
    if (teamLower.includes('2009') || teamLower.includes('f16') || teamLower.includes('f 16')) return 'Flickor 16 (F09)';
    if (teamLower.includes('2010') || teamLower.includes('p16') || teamLower.includes('p 16')) return 'P16 (09/10)';
  }

  if (birthYear) {
    const year = parseInt(birthYear, 10);
    const isFemale = s.includes('f') || s.includes('flickor') || s.includes('dam');

    if (year === 2012) return isFemale ? 'F-13 (2012)' : 'P-13';
    if (year === 2013) return 'P-13';
    if (year === 2011) return 'P-11';
    if (year === 2009) return isFemale ? 'Flickor 16 (F09)' : 'P16 (09/10)';
    if (year === 2010) return 'P16 (09/10)';
  }

  return DEFAULT_TEAM_TYPE;
}

function inferTeamTypeFromSeries(series, homeName, awayName, isHome) {
  const ourTeam = isHome ? homeName : awayName;
  const opponent = isHome ? awayName : homeName;

  const seriesMatch = matchRule(series, SERIES_RULES);
  if (seriesMatch) return seriesMatch;

  const ourTeamMatch = matchRule(ourTeam, TEAM_RULES);
  if (ourTeamMatch) return ourTeamMatch;

  const opponentMatch = matchRule(opponent, TEAM_RULES);
  if (opponentMatch) return opponentMatch;

  const legacyResult = legacyInfer(series, homeName, awayName, isHome);
  if (legacyResult !== DEFAULT_TEAM_TYPE) return legacyResult;

  return DEFAULT_TEAM_TYPE;
}

module.exports = {
  inferTeamTypeFromSeries,
  DEFAULT_TEAM_TYPE,
};
