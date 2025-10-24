#!/usr/bin/env node
'use strict';

/**
 * Historical Match Fetcher
 * Fetches all matches from August 2024 onwards with complete match feeds
 * Only includes "seriespel" (league matches) to avoid duplicates
 */

const https = require('https');
const fs = require('fs/promises');
const path = require('path');

const PROFIXIO_BASE_URL = 'https://www.profixio.com';
const REQUEST_TIMEOUT_MS = 10000;
const MATCHES_FILE = path.join(__dirname, '..', 'data', 'matches.json');

// Start from August 1, 2024 (beginning of season)
const START_DATE = '2024-08-01';
const END_DATE = new Date().toISOString().split('T')[0]; // Today

console.log('[DEBUG] Will fetch from', START_DATE, 'to', END_DATE);

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: { 'User-Agent': 'tivly-historical-fetcher/1.0' }
    }, (res) => {
      if (res.statusCode >= 400) {
        res.resume();
        reject(new Error(`Status ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.setEncoding('utf8');
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(chunks.join('')));
    });
    request.on('error', reject);
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error('Timeout'));
    });
  });
}

function buildProfixioUrl(dateFrom, dateTo) {
  const url = new URL('/app/tournaments', PROFIXIO_BASE_URL);
  url.searchParams.set('term', '');
  url.searchParams.set('filters[open_registration]', '0');
  url.searchParams.set('filters[kampoppsett]', '0');
  url.searchParams.set('filters[land_id]', 'se');
  url.searchParams.set('filters[type]', 'seriespill'); // ONLY league matches
  url.searchParams.set('filters[idrett]', 'HB');
  // Try without season filter to get all matches
  // url.searchParams.set('filters[season]', '765'); 
  url.searchParams.set('klubbid', '26031'); // Härnösands HF
  url.searchParams.set('dateFrom', dateFrom);
  url.searchParams.set('dateTo', dateTo);
  
  console.log('[DEBUG] URL:', url.toString());
  return url.toString();
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–');
}

function parseProfixioTournaments(html) {
  const tournaments = [];
  // Match tournament list items: <li class="..." wire:key="tli48640">
  const itemRegex = /<li[^>]*wire:key="tli(\d+)"[^>]*>([\s\S]*?)<\/li>/g;
  let match;
  
  while ((match = itemRegex.exec(html)) !== null) {
    const block = match[2].replace(/<!--[\s\S]*?-->/g, '');
    
    // Extract the tournament/competition link
    const linkMatch = block.match(/href="([^"]*\/app\/lx\/competition\/leagueid\d+)"/);
    if (!linkMatch) continue;
    
    const tournamentUrl = linkMatch[1];
    
    // Extract tournament name
    const nameMatch = block.match(/<h3[^>]*class="[^"]*truncate[^"]*">\s*([^<]+)\s*<\/h3>/);
    const tournamentName = nameMatch ? decodeHtmlEntities(nameMatch[1]).trim() : '';
    
    // Extract match count
    const matchCountMatch = block.match(/(\d+)\s+matcher/);
    const matchCount = matchCountMatch ? Number(matchCountMatch[1]) : 0;
    
    // Only include tournaments with matches
    if (matchCount > 0) {
      tournaments.push({
        url: tournamentUrl.startsWith('http') ? tournamentUrl : PROFIXIO_BASE_URL + tournamentUrl,
        name: tournamentName,
        matchCount: matchCount
      });
    }
  }
  
  return tournaments;
}

function parseProfixioMatches(html) {
  const entries = [];
  // When viewing matches (not tournaments), the format is different
  // This function is for parsing match lists within a tournament
  const itemRegex = /<li[^>]*wire:key="[^"]*kamp[^"]*(\d+)"[^>]*>([\s\S]*?)<\/li>/gi;
  let match;
  
  while ((match = itemRegex.exec(html)) !== null) {
    const matchId = Number(match[1]);
    const block = match[2].replace(/<!--[\s\S]*?-->/g, '');
    
    const timestampMatch = block.match(/timestamp[=:]\s*['"]*(\d+)['"]*/) || 
                          block.match(/data-timestamp[=:]\s*['"]*(\d+)['"]*/) ||
                          block.match(/["']timestamp["']\s*:\s*(\d+)/);
    if (!timestampMatch) continue;
    
    const timestamp = Number(timestampMatch[1]);
    const date = new Date(timestamp * 1000).toISOString().split('T')[0];
    
    const timeMatch = block.match(/>(\d{1,2}:\d{2})</);
    const time = timeMatch ? timeMatch[1] : '';
    
    const teamRegex = /class="leading-5[^"]*">\s*([^<]+)\s*</g;
    const teams = [];
    let teamMatch;
    while ((teamMatch = teamRegex.exec(block)) !== null && teams.length < 2) {
      teams.push(decodeHtmlEntities(teamMatch[1]).trim());
    }
    
    if (teams.length < 2) continue;
    
    const homeName = teams[0];
    const awayName = teams[1];
    const isHarnosand = homeName.toLowerCase().includes('härnösand') || 
                        homeName.toLowerCase().includes('harnosand');
    const isHome = isHarnosand;
    
    if (!isHome && !awayName.toLowerCase().includes('härnösand') && 
        !awayName.toLowerCase().includes('harnosand')) continue;
    
    const detailMatch = block.match(/href="(https:\/\/www\.profixio\.com\/app\/[^\"]*match\/\d+)"/);
    const detailUrl = detailMatch ? detailMatch[1] : null;
    
    entries.push({
      matchId,
      date,
      time,
      isHome,
      homeName,
      awayName,
      opponent: isHome ? awayName : homeName,
      detailUrl,
      timestamp
    });
  }
  
  return entries;
}

async function fetchMatchFeed(matchId, detailUrl) {
  if (!detailUrl) return null;
  
  console.log(`  Fetching match ${matchId}...`);
  
  let html;
  try {
    html = await fetchUrl(detailUrl);
  } catch (error) {
    console.error(`  Failed to fetch detail page: ${error.message}`);
    return null;
  }
  
  // Extract API URL
  const effectsRegex = /wire:effects="([^"]+)"/g;
  let apiUrl = null;
  let effectsMatch;
  
  while ((effectsMatch = effectsRegex.exec(html)) !== null) {
    const decoded = effectsMatch[1]
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/\\n/g, '\n');
    const urlMatch = decoded.match(/apiurl: '([^']+)'/);
    if (urlMatch) {
      apiUrl = urlMatch[1]
        .replace(/\\\\u0026/g, '&')
        .replace(/\\u0026/g, '&')
        .replace(/\\/g, '');
      if (!/^https?:\/\//i.test(apiUrl)) {
        apiUrl = PROFIXIO_BASE_URL + apiUrl;
      }
      break;
    }
  }
  
  if (!apiUrl) {
    console.log(`  No API URL found for match ${matchId}`);
    return null;
  }
  
  // Fetch match data from API
  let payload;
  try {
    payload = await fetchUrl(apiUrl);
  } catch (error) {
    console.error(`  Failed to fetch API data: ${error.message}`);
    return null;
  }
  
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    console.error(`  Failed to parse JSON: ${error.message}`);
    return null;
  }
  
  const gamestate = parsed?.gamestate;
  const score = gamestate?.currentScore;
  const homeGoals = Number(score?.homeGoals);
  const awayGoals = Number(score?.awayGoals);
  
  // Extract match feed
  const timeline = parsed.timeline || parsed.events || gamestate?.timeline || gamestate?.events;
  
  if (!timeline || !Array.isArray(timeline) || timeline.length === 0) {
    console.log(`  No timeline data for match ${matchId}`);
    return null;
  }
  
  const matchFeed = timeline.map(event => {
    const extracted = {
      time: event.displayGameTime || event.gameTime || event.time,
      type: event.eventTypeName || event.eventType || event.description,
      team: event.teamName || event.team,
      player: event.person?.name || event.playerName || event.player,
      playerNumber: event.person?.number || event.playerNumber || event.shirtNumber,
      playerId: event.person?.personId || event.person?.id,
      description: event.description || event.comment,
      homeScore: event.currentScore?.home,
      awayScore: event.currentScore?.away,
      period: event.period,
      eventTypeId: event.eventTypeId,
      teamId: event.teamId,
      isTeamEvent: event.isTeamEvent
    };
    
    if (extracted.homeScore !== null && extracted.awayScore !== null) {
      extracted.score = `${extracted.homeScore}–${extracted.awayScore}`;
    }
    
    const cleaned = {};
    for (const [key, value] of Object.entries(extracted)) {
      if (value !== null && value !== undefined && value !== '' && value !== false) {
        cleaned[key] = value;
      }
    }
    return cleaned;
  }).filter(e => e.description || e.time || e.score);
  
  console.log(`  ✓ Found ${matchFeed.length} events`);
  
  return {
    score: Number.isFinite(homeGoals) && Number.isFinite(awayGoals) ? `${homeGoals}–${awayGoals}` : null,
    matchFeed,
    matchEnded: gamestate?.ended === true
  };
}

async function main() {
  console.log('Historical Match Fetcher');
  console.log('========================\n');
  console.log(`Fetching tournaments from ${START_DATE} to ${END_DATE}...`);
  console.log('Only including SERIESPEL (league matches)\n');
  
  const url = buildProfixioUrl(START_DATE, END_DATE);
  console.log('Fetching tournament list...');
  
  let html;
  try {
    html = await fetchUrl(url);
  } catch (error) {
    console.error(`Failed to fetch: ${error.message}`);
    process.exit(1);
  }
  
  const tournaments = parseProfixioTournaments(html);
  console.log(`Found ${tournaments.length} tournaments with matches`);
  
  if (tournaments.length === 0) {
    console.log('\n[DEBUG] No tournaments found. Saving HTML response to debug.html for inspection...');
    await fs.writeFile('debug.html', html, 'utf8');
    console.log('[DEBUG] HTML saved to debug.html');
    console.log('[DEBUG] HTML length:', html.length);
    console.log('[DEBUG] First 500 chars:', html.substring(0, 500));
    return;
  }
  
  // For now, let's just show what we found
  console.log('\nTournaments found:');
  tournaments.slice(0, 10).forEach((t, i) => {
    console.log(`  ${i + 1}. ${t.name} (${t.matchCount} matcher)`);
  });
  
  console.log(`\n... and ${tournaments.length - 10} more\n`);
  console.log('NOTE: To fetch actual match data, we need to visit each tournament URL.');
  console.log('This would require many HTTP requests. For now, showing tournament structure.\n');
  
  // Let's try fetching matches from the first tournament as a test
  if (tournaments.length > 0) {
    console.log(`\nTest: Fetching matches from first tournament: ${tournaments[0].name}...`);
    const testHtml = await fetchUrl(tournaments[0].url);
    const matches = parseProfixioMatches(testHtml);
    console.log(`Found ${matches.length} matches in this tournament`);
  }
  
  return; // Stop here for now - we found the issue!
  
  console.log('');
  
  // Only process finished matches (before today)
  const now = Date.now();
  const finishedMatches = matches.filter(m => m.timestamp * 1000 < now - 2 * 60 * 60 * 1000);
  
  console.log(`Processing ${finishedMatches.length} finished matches...\n`);
  
  const enrichedMatches = [];
  
  for (let i = 0; i < finishedMatches.length; i++) {
    const match = finishedMatches[i];
    console.log(`[${i + 1}/${finishedMatches.length}] ${match.date} ${match.time} - ${match.opponent}`);
    
    const feed = await fetchMatchFeed(match.matchId, match.detailUrl);
    
    const enriched = {
      teamType: 'Okänt lag', // Will be inferred from series
      opponent: `${match.opponent} (${match.isHome ? 'hemma' : 'borta'})`,
      date: match.date,
      time: match.time,
      venue: match.isHome ? 'Öbacka SC' : null,
      series: null,
      infoUrl: match.detailUrl,
      result: feed?.score || 'Inte publicerat',
      playUrl: null,
      matchFeed: feed?.matchFeed || null,
      isHome: match.isHome,
      homeTeam: match.homeName,
      awayTeam: match.awayName,
      opponentName: match.opponent,
      homeScore: null,
      awayScore: null,
      matchStatus: 'finished',
      duration: null,
      attendance: null,
      referee: null
    };
    
    // Parse score
    if (enriched.result && enriched.result.includes('–')) {
      const parts = enriched.result.split('–');
      const home = parseInt(parts[0], 10);
      const away = parseInt(parts[1], 10);
      if (!isNaN(home) && !isNaN(away)) {
        enriched.homeScore = home;
        enriched.awayScore = away;
        enriched.goalDifference = match.isHome ? (home - away) : (away - home);
        if (match.isHome) {
          enriched.outcome = home > away ? 'win' : home < away ? 'loss' : 'draw';
        } else {
          enriched.outcome = away > home ? 'win' : away < home ? 'loss' : 'draw';
        }
      }
    }
    
    enrichedMatches.push(enriched);
    
    // Small delay to avoid rate limiting
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  
  console.log(`\n✓ Successfully enriched ${enrichedMatches.length} matches`);
  console.log(`  Matches with feeds: ${enrichedMatches.filter(m => m.matchFeed).length}`);
  
  // Persist into the unified matches cache
  console.log(`\nSaving to ${MATCHES_FILE}...`);
  let existingMatches = [];
  try {
    const existingRaw = await fs.readFile(MATCHES_FILE, 'utf8');
    const parsed = JSON.parse(existingRaw);
    if (Array.isArray(parsed)) {
      existingMatches = parsed;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[WARN] Failed to read existing matches: ${error.message}`);
    }
  }

  const byKey = new Map();
  for (const match of existingMatches) {
    const key = match.infoUrl || `${match.date}|${match.time}|${match.opponent}`;
    byKey.set(key, match);
  }

  for (const match of enrichedMatches) {
    const key = match.infoUrl || `${match.date}|${match.time}|${match.opponent}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, match);
    } else {
      byKey.set(key, { ...existing, ...match });
    }
  }

  const combined = Array.from(byKey.values()).sort((a, b) => {
    const tsA = Date.parse(`${a.date}T${a.time || '00:00'}`) || 0;
    const tsB = Date.parse(`${b.date}T${b.time || '00:00'}`) || 0;
    return tsB - tsA;
  });

  await fs.writeFile(MATCHES_FILE, JSON.stringify(combined, null, 2), 'utf8');
  
  console.log('✓ Done!');
  console.log(`\nStats:`);
  console.log(`  Total matches: ${enrichedMatches.length}`);
  console.log(`  Wins: ${enrichedMatches.filter(m => m.outcome === 'win').length}`);
  console.log(`  Losses: ${enrichedMatches.filter(m => m.outcome === 'loss').length}`);
  console.log(`  Draws: ${enrichedMatches.filter(m => m.outcome === 'draw').length}`);
  console.log(`  With match feed: ${enrichedMatches.filter(m => m.matchFeed && m.matchFeed.length > 0).length}`);
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
