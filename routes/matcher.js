'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const https = require('https');
const { inferTeamTypeFromSeries, DEFAULT_TEAM_TYPE } = require('../teamtype-inference');

const router = express.Router();

// REMOVED: laget.se URLs - now using only Profixio
// const BASE_URL = 'https://www.laget.se';
// const CALENDAR_BASE_URL = 'https://www.laget.se/HarnosandsHF/Event/FilterEvents';
const DATA_DIR = path.join(__dirname, '..', 'data');
const MATCHES_FILE = path.join(DATA_DIR, 'matches.json');
const UPDATE_INTERVAL_MS = 10_000; // refresh Profixio data every 10 seconds
const REQUEST_TIMEOUT_MS = 8_000;
const MATCH_TARGET_COUNT = 1000; // Increased from 100
const MAX_MONTH_LOOKAHEAD = 12; // Look ahead 12 months for comprehensive coverage
const DETAIL_CACHE_TTL_MS = 15 * 60 * 1000;
const PROFIXIO_BASE_URL = 'https://www.profixio.com';
const PROFIXIO_PLAY_BASE_URL = 'https://www.profixio.com/app/matches';
const PROFIXIO_MATCHES_PATH = '/app/tournaments';
const PROFIXIO_SCORE_CACHE_TTL_MS = 10_000;
const PROFIXIO_DETAIL_CACHE_TTL_MS = 15 * 60 * 1000;
const PROFIXIO_RESULT_LOOKAHEAD_MS = 6 * 60 * 60 * 1000;
const PROFIXIO_LIST_CACHE_TTL_MS = 30_000;
const CLUB_NAME_NORMALIZED = 'harnosandshf';
const LOOKBACK_DAYS = 14; // Include matches from the past 2 weeks to keep recent games visible
const LOOKBACK_MS = LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
const UNPUBLISHED_THRESHOLD_MS = 3 * 60 * 60 * 1000;
const DEFAULT_HOME_VENUE = 'Öbacka SC'; // Fallback venue for home games
const OLD_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours - keep finished matches in current for longer
const MATCH_DURATION_MS = 90 * 60 * 1000; // Average handball match: 60 min + 30 min buffer = 90 min
const PROFIXIO_MAX_PAGE_SIZE = 25;
const PROFIXIO_MAX_RECURSION_DEPTH = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const STOCKHOLM_TZ = 'Europe/Stockholm';
const FINISHED_GRACE_MS = 2 * 60 * 60 * 1000; // Keep recently finished games visible in current file for 2h
const STALE_LIVE_MS = MATCH_DURATION_MS + 30 * 60 * 1000; // After ~2h treat lingering live games as finished

const HTML_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  auml: 'ä',
  Auml: 'Ä',
  ouml: 'ö',
  Ouml: 'Ö',
  aring: 'å',
  Aring: 'Å',
  aelig: 'æ',
  AElig: 'Æ',
  oslash: 'ø',
  Oslash: 'Ø',
};
const PROFIXIO_MONTH_MAP = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  maj: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  okt: 10,
  nov: 11,
  dec: 12,
};
let latestMatches = [];
let latestCurrentMatches = [];
let latestOldMatches = [];
let currentUpdate = null;
let intervalHandle = null;
const detailCache = new Map();
const profixioScoreCache = new Map();
const profixioApiCache = new Map();
const profixioListCache = { key: null, fetchedAt: 0, entries: [] };

function decodeHtmlEntities(input) {
  if (!input) return '';
  return input
    .replace(/&#(\d+);/g, (_match, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&([a-z]+);/gi, (match, name) => {
      const key = name in HTML_ENTITY_MAP ? name : name.toLowerCase();
      return HTML_ENTITY_MAP[key] || match;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDate(year, month, day) {
  const paddedMonth = String(month).padStart(2, '0');
  const paddedDay = String(day).padStart(2, '0');
  return `${year}-${paddedMonth}-${paddedDay}`;
}

function formatDateFromDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return formatDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function parseDateString(value) {
  if (!value || typeof value !== 'string') return null;
  const parts = value.split('-');
  if (parts.length !== 3) return null;
  const [yearStr, monthStr, dayStr] = parts;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if ([year, month, day].some((n) => !Number.isFinite(n))) return null;
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function normalizeDate(date) {
  if (!(date instanceof Date)) return null;
  const normalized = new Date(date);
  normalized.setHours(0, 0, 0, 0);
  return normalized;
}

function addDays(date, days) {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

function sanitizeTextValue(value) {
  if (!value) return null;
  return decodeHtmlEntities(String(value))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeName(value) {
  return decodeHtmlEntities(String(value || ''))
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function createMatchKey(date, time, isHome, opponentName) {
  const normalizedOpponent = normalizeName(opponentName);
  const normalizedTime = typeof time === 'string' ? time.trim() : '';
  return `${date}|${normalizedTime}|${isHome ? 'H' : 'A'}|${normalizedOpponent}`;
}

function parseOpponentField(raw) {
  if (!raw) return { name: '', isHome: null };
  const match = String(raw)
    .replace(/\s+/g, ' ')
    .trim()
    .match(/^(.*?)(?:\s*\((hemma|borta)\))?$/i);
  if (!match) return { name: raw, isHome: null };
  const name = decodeHtmlEntities(match[1] || '').trim();
  const marker = match[2] ? match[2].toLowerCase() : null;
  const isHome = marker === 'hemma' ? true : marker === 'borta' ? false : null;
  return { name, isHome };
}
function resolveDateFromTimestamp(timestamp) {
  const value = Number(timestamp);
  if (!Number.isFinite(value)) return null;
  const date = new Date(value * 1000);
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

function shiftDate(date, deltaMs) {
  const next = new Date(date.getTime() + deltaMs);
  const year = next.getFullYear();
  const month = String(next.getMonth() + 1).padStart(2, '0');
  const day = String(next.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function buildProfixioUrl(dateFrom, dateTo) {
  // Use the tournaments endpoint with filters for Härnösands HF matches
  const url = new URL('/app/tournaments', PROFIXIO_BASE_URL);
  url.searchParams.set('term', '');
  url.searchParams.set('filters[open_registration]', '0');
  url.searchParams.set('filters[kampoppsett]', '0');
  url.searchParams.set('filters[land_id]', 'se');
  url.searchParams.set('filters[type]', 'seriespill');
  url.searchParams.set('filters[idrett]', 'HB');
  url.searchParams.set('filters[listingtype]', 'matches');
  url.searchParams.set('filters[season]', '765');
  url.searchParams.set('klubbid', '26031');
  url.searchParams.set('dateFrom', dateFrom);
  url.searchParams.set('dateTo', dateTo);
  return url.toString();
}

function getTimeZoneOffsetMinutes(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date);
    const map = {};
    for (const { type, value } of parts) {
      map[type] = value;
    }
    const asUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      Number(map.hour),
      Number(map.minute),
      Number(map.second),
    );
    return (asUtc - date.getTime()) / (60 * 1000);
  } catch (error) {
    console.error('[matcher] failed to compute timezone offset', error);
    return date.getTimezoneOffset() * -1;
  }
}

function parseEventTimestamp(dateStr, timeStr) {
  if (!dateStr) return null;
  const [year, month, day] = dateStr.split('-').map((value) => Number(value));
  if (![year, month, day].every((value) => Number.isFinite(value))) return null;
  let hours = 0;
  let minutes = 0;
  if (typeof timeStr === 'string') {
    const match = timeStr.trim().match(/(\d{1,2}):(\d{2})/);
    if (match) {
      hours = Number(match[1]);
      minutes = Number(match[2]);
      if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
        hours = 0;
        minutes = 0;
      }
    }
  }
  const baseUtc = new Date(Date.UTC(year, month - 1, day, hours, minutes, 0, 0));
  if (Number.isNaN(baseUtc.getTime())) return null;
  const stockholmOffsetMinutes = getTimeZoneOffsetMinutes(baseUtc, STOCKHOLM_TZ);
  const timestamp = baseUtc.getTime() - stockholmOffsetMinutes * 60 * 1000;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function matchFeedIndicatesFinished(match) {
  if (!match || !Array.isArray(match.matchFeed)) return false;
  return match.matchFeed.some((event) => {
    if (!event) return false;
    if (typeof event.type === 'string' && event.type.toLowerCase().includes('matchen är slut')) return true;
    if (Number(event.eventTypeId) === 189) return true;
    return false;
  });
}

function computeTimeFields(match, timestamp, now) {
  if (!match) return;
  if (!Number.isFinite(timestamp)) {
    match.timeUntil = null;
    match.elapsedMinutes = null;
    return;
  }

  const diff = timestamp - now;
  if (diff > 0) {
    const minutes = Math.floor(diff / 60000);
    if (minutes >= 24 * 60) {
      const days = Math.round(minutes / (24 * 60));
      match.timeUntil = `${days} day${days === 1 ? '' : 's'}`;
    } else if (minutes >= 60) {
      const hours = Math.round(minutes / 60);
      match.timeUntil = `${hours} hour${hours === 1 ? '' : 's'}`;
    } else {
      const mins = Math.max(minutes, 0);
      match.timeUntil = `${mins} minute${mins === 1 ? '' : 's'}`;
    }
    match.elapsedMinutes = null;
  } else {
    match.timeUntil = null;
    const elapsed = Math.max(Math.floor((now - timestamp) / 60000), 0);
    match.elapsedMinutes = elapsed;
  }
}

function hasMatchEnded(match, timestamp, now) {
  if (!match) return false;

  if (match.matchStatus === 'finished') return true;
  if (matchFeedIndicatesFinished(match)) return true;

  if (Number.isFinite(timestamp)) {
    const timeSinceStart = now - timestamp;
    if (timeSinceStart > STALE_LIVE_MS) return true;
    const result = typeof match.result === 'string' ? match.result.trim() : null;
    if (result === 'Inte publicerat' && timeSinceStart > MATCH_DURATION_MS) {
      return true;
    }
    if (result && result !== '0–0' && result !== 'Inte publicerat' && result.includes('–') && timeSinceStart > MATCH_DURATION_MS) {
      return true;
    }
    if (match.matchStatus === 'live' && timeSinceStart > MATCH_DURATION_MS) {
      return false;
    }
  }

  return false;
}

function shouldStayInCurrent(match, timestamp, now) {
  const ended = hasMatchEnded(match, timestamp, now);
  if (!ended) return true;
  if (!Number.isFinite(timestamp)) return false;
  return now - timestamp < FINISHED_GRACE_MS;
}

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        headers: {
          'User-Agent': 'tivly-matcher/1.0',
        },
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          const error = new Error(`Request failed with status ${res.statusCode}`);
          res.resume();
          reject(error);
          return;
        }
        const chunks = [];
        res.setEncoding('utf8');
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(chunks.join('')));
      },
    );

    request.on('error', reject);

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error('Request timed out'));
    });
  });
}

function parseProfixioMatches(html) {
  const entries = [];
  if (!html) return entries;
  const itemRegex = /<li[^>]*wire:key="listkamp_(\d+)"[^>]*>([\s\S]*?)<\/li>/g;
  let match;
  while ((match = itemRegex.exec(html)) !== null) {
    const matchId = Number(match[1]);
    if (!Number.isFinite(matchId)) continue;
    const rawBlock = match[2] || '';
    const cleanedBlock = rawBlock.replace(/<!--[\s\S]*?-->/g, '');
    const timestampMatch = cleanedBlock.match(/timestamp:\s*(\d+)/);
    const timestampValue = timestampMatch ? resolveDateFromTimestamp(timestampMatch[1]) : null;
    const timeMatch = cleanedBlock.match(/>(\d{1,2}:\d{2})</);
    const timeValue = timeMatch ? timeMatch[1].trim() : '';
    if (!timestampValue) continue;
    const teamRegex = /class="leading-5[^"]*">\s*([^<]+)\s*</g;
    const teams = [];
    let teamMatch;
    while ((teamMatch = teamRegex.exec(cleanedBlock)) !== null) {
      const name = decodeHtmlEntities(teamMatch[1] || '').trim();
      if (name) teams.push(name);
      if (teams.length === 2) break;
    }
    if (teams.length < 2) continue;
    const homeName = teams[0];
    const awayName = teams[1];
    const homeNorm = normalizeName(homeName);
    const awayNorm = normalizeName(awayName);
    let isHome = null;
    let opponentNorm = '';
    if (homeNorm.includes(CLUB_NAME_NORMALIZED)) {
      isHome = true;
      opponentNorm = awayNorm;
    } else if (awayNorm.includes(CLUB_NAME_NORMALIZED)) {
      isHome = false;
      opponentNorm = homeNorm;
    } else {
      continue;
    }
    const detailMatch = cleanedBlock.match(/href="(https:\/\/www\.profixio\.com\/app\/[^\"]*match\/\d+)"/);
    const detailUrl = detailMatch ? detailMatch[1] : null;

    // Extract venue - try multiple patterns to catch different HTML structures
    let venue = null;
    const venuePatterns = [
      // Pattern 1: Look for text containing "hall" or common venue terms
      /<div[^>]*class="[^"]*text-gray-600[^"]*"[^>]*>\s*([^<]*(?:hall|Hall|hallen|arena|Arena|sporthall|Sporthall)[^<]*)<\/div>/i,
      // Pattern 2: Location information near match details
      /<div[^>]*>\s*([^<]*(?:hall|Hall)[^<]*)<\/div>/i,
      // Pattern 3: Any div with venue-like content
      />\s*([A-ZÅÄÖ][a-zåäö]+\s+(?:hall|Hall|sporthall|Sporthall|arena|Arena)[^<]*)</i
    ];
    
    for (const pattern of venuePatterns) {
      const match = cleanedBlock.match(pattern);
      if (match) {
        const extracted = decodeHtmlEntities(match[1].trim());
        // Filter out noise
        if (extracted && 
            extracted.length > 3 && 
            extracted.length < 100 &&
            !extracted.includes('timestamp') &&
            !extracted.includes('handbollplay')) {
          venue = extracted;
          break;
        }
      }
    }

    // If home match and no venue found, use default
    if (isHome && !venue) {
      venue = DEFAULT_HOME_VENUE;
    }
    if (venue) {
      venue = sanitizeTextValue(venue);
    }

    // Extract series/division - try multiple patterns to get tournament/league name
    let series = null;
    const seriesPatterns = [
      // Pattern 1: Common Profixio layout where the league is in a gray helper div
      /<div[^>]*class="[^"]*text-gray-500[^"]*"[^>]*>\s*([^<]+(?:seriespel|division|liga|klass|serie)[^<]*)<\/div>/i,
      // Pattern 2: Any gray text that looks like a series name
      /<div[^>]*class="[^"]*text-sm[^"]*text-gray-500[^"]*"[^>]*>\s*([^<]+)<\/div>/i,
      // Pattern 3: Broader pattern for series info
      /text-gray-500[^>]*>\s*([^<]+(?:F14|F16|F19|P12|P14|P16|Herr|Dam)[^<]*)</i,
      // Pattern 4: Look for recognizable keywords
      />\s*([^<]*(?:Flickor|Pojkar|Herr|Dam)\s*-\s*[^<]+)<\/div>/i
    ];
    
    for (const pattern of seriesPatterns) {
      const match = cleanedBlock.match(pattern);
      if (match) {
        const extracted = decodeHtmlEntities(match[1].trim());
        // Filter out non-series text
        if (extracted && 
            extracted.length > 3 &&
            extracted.length < 200 &&
            !extracted.includes('handbollplay') && 
            !extracted.includes('Spelhall') &&
            !extracted.includes('timestamp') &&
            !extracted.includes('watching') &&
            (extracted.includes('Division') || 
             extracted.includes('Herr') || 
             extracted.includes('Dam') ||
             extracted.includes('Pojkar') ||
             extracted.includes('Flickor') ||
             extracted.includes('USM') ||
             extracted.includes('serie') ||
             /F\d{2}|P\d{2}/.test(extracted))) {
          series = extracted;
          break;
        }
      }
    }
    if (series) {
      series = sanitizeTextValue(series);
    }

    // Extract play URL from multiple possible sources
    let playUrl = null;

    // Try different URL patterns in order of priority
    const urlPatterns = [
      // HandbollPlay URLs - match full URL with query parameters
      /href="(https:\/\/handbollplay\.se\/[^"]+)"/i,
      // HandbollPlay with escaped quotes (in HTML attributes)
      /href='(https:\/\/handbollplay\.se\/[^']+)'/i,
      // HandbollPlay in amp format
      /href=&quot;(https:\/\/handbollplay\.se\/[^&]+)&quot;/i,
      // Streaming service URLs
      /href="(https:\/\/(?:[^.]+\.)?streaming[^\"]+?)"/i,
      // General video/stream URLs
      /href="(https:\/\/(?:play|live|video|stream)\.[^\"]+?)"/i,
      // Match-specific streaming URLs
      /href="(https:\/\/[^\"]*(?:match|game|event)\/stream\/[^\"]+?)"/i
    ];

    for (const pattern of urlPatterns) {
      const match = cleanedBlock.match(pattern);
      if (match) {
        let url = match[1];
        // Decode HTML entities if present
        url = url.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'");
        try {
          const urlObj = new URL(url);
          // Validate URL: only accept handbollplay domain (allow subdomains)
          if (urlObj.hostname && urlObj.hostname.toLowerCase().endsWith('handbollplay.se')) {
            playUrl = url;
            break;
          }
        } catch (e) {
          // Invalid URL, continue to next pattern
          continue;
        }
      }
    }

    // Do NOT fallback to profixio/game/detail URLs as playUrl. We only accept handbollplay.

    // NEW: Infer teamType from series name (replaces laget.se dependency)
    const teamType = inferTeamTypeFromSeries(series, homeName, awayName, isHome);
    
    // Debug log for teamType inference
    if (teamType === DEFAULT_TEAM_TYPE && series) {
      console.log(`[matcher] Could not infer teamType for series: "${series}"`);
    }

    entries.push({
      matchId,
      date: timestampValue,
      time: timeValue,
      isHome,
      opponentNorm,
      opponentName: isHome ? awayName : homeName,
      homeName,
      awayName,
      detailUrl,
      timestampSeconds: timestampMatch ? Number(timestampMatch[1]) : null,
      venue,
      series,
      playUrl,
      teamType, // NEW: Include inferred teamType
      opponent: `${isHome ? awayName : homeName} (${isHome ? 'hemma' : 'borta'})`, // NEW: Full opponent string
      infoUrl: detailUrl // NEW: Use Profixio URL as infoUrl (replaces laget.se)
    });
  }
  return entries;
}

async function fetchProfixioMatchesRange(dateFrom, dateTo) {
  const key = `${dateFrom}:${dateTo}`;
  const now = Date.now();
  
  // Use cached data if fresh enough
  if (profixioListCache.key === key && now - profixioListCache.fetchedAt < PROFIXIO_LIST_CACHE_TTL_MS) {
    console.log(`[matcher] Using cached Profixio matches (${profixioListCache.entries.length} entries)`);
    return profixioListCache.entries;
  }
  
  let entries = [];
  try {
    entries = await fetchAllProfixioMatches(dateFrom, dateTo);
  } catch (error) {
    console.error('[matcher] profixio list fetch failed', error);
    // Return cached data on error
    if (profixioListCache.entries && profixioListCache.entries.length > 0) {
      console.warn(`[matcher] Using stale cache due to fetch error (${profixioListCache.entries.length} entries)`);
      return profixioListCache.entries;
    }
    return [];
  }
  
  // If no entries returned, check if we have cached data
  if (!entries || entries.length === 0) {
    if (profixioListCache.entries && profixioListCache.entries.length > 0) {
      console.warn(
        `[matcher] Profixio returned 0 entries for ${dateFrom} to ${dateTo}; reusing cached ${profixioListCache.entries.length} entries`,
      );
      return profixioListCache.entries;
    }
    console.warn(`[matcher] No matches found for ${dateFrom} to ${dateTo}`);
    return [];
  }
  
  // Update cache with fresh data
  profixioListCache.key = key;
  profixioListCache.entries = entries;
  profixioListCache.fetchedAt = now;
  console.log(`[matcher] Cached ${entries.length} Profixio matches`);
  return entries;
}

function extractHandbollPlayUrl(detailHtml) {
  if (!detailHtml) return null;
  
  // Try different patterns to find handbollplay.se URLs
  const urlPatterns = [
    // Standard href with double quotes
    /href="(https:\/\/handbollplay\.se\/[^"]+)"/i,
    // href with single quotes
    /href='(https:\/\/handbollplay\.se\/[^']+)'/i,
    // URL in JavaScript or encoded context
    /['"]?(https:\/\/handbollplay\.se\/[^\s"'<>]+)['"]?/i
  ];

  for (const pattern of urlPatterns) {
    const match = detailHtml.match(pattern);
    if (match) {
      let url = match[1];
      // Decode HTML entities
      url = url.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'");
      try {
        const urlObj = new URL(url);
        if (urlObj.hostname && urlObj.hostname.toLowerCase().endsWith('handbollplay.se')) {
          return url;
        }
      } catch (e) {
        continue;
      }
    }
  }
  return null;
}

function extractProfixioApiUrl(detailHtml) {
  if (!detailHtml) return null;
  const decode = (value) => value.replace(/&quot;/g, '"').replace(/&#039;/g, "'");
  const effectsRegex = /wire:effects="([^"]+)"/g;
  let match;
  while ((match = effectsRegex.exec(detailHtml)) !== null) {
    const decoded = decode(match[1]).replace(/\\n/g, '\n');
    const urlMatch = decoded.match(/apiurl: '([^']+)'/);
    if (!urlMatch) continue;
    let apiUrl = urlMatch[1]
      .replace(/\\\\u0026/g, '&')
      .replace(/\\u0026/g, '&')
      .replace(/\\/g, '');
    if (!/^https?:\/\//i.test(apiUrl)) {
      apiUrl = `${PROFIXIO_BASE_URL}${apiUrl}`;
    }
    return apiUrl;
  }
  return null;
}

async function getProfixioApiUrl(matchId, detailUrl) {
  const now = Date.now();
  const cached = profixioApiCache.get(matchId);
  if (cached && now < cached.expiresAt - 60_000) {
    return { apiUrl: cached.apiUrl, playUrl: cached.playUrl };
  }
  if (!detailUrl) return { apiUrl: null, playUrl: null };
  let html;
  try {
    html = await fetchUrl(detailUrl);
  } catch (error) {
    console.error(`[matcher] profixio detail fetch failed for ${matchId}`, error);
    return { apiUrl: null, playUrl: null };
  }
  const apiUrl = extractProfixioApiUrl(html);
  const playUrl = extractHandbollPlayUrl(html);
  if (!apiUrl) return { apiUrl: null, playUrl };
  const expiresMatch = apiUrl.match(/expires=(\d+)/);
  const expiresAt = expiresMatch ? Number(expiresMatch[1]) * 1000 : now + PROFIXIO_API_CACHE_TTL_MS;
  profixioApiCache.set(matchId, { apiUrl, playUrl, expiresAt });
  return { apiUrl, playUrl };
}

async function fetchProfixioScore(matchId, detailUrl, matchContext = {}) {
  const now = Date.now();
  const cached = profixioScoreCache.get(matchId);
  if (cached && now - cached.fetchedAt < PROFIXIO_SCORE_CACHE_TTL_MS) {
    return cached.result;
  }
  let { apiUrl, playUrl } = await getProfixioApiUrl(matchId, detailUrl);
  if (!apiUrl) {
    profixioScoreCache.set(matchId, { fetchedAt: now, result: { score: null, playUrl } });
    return { score: null, playUrl };
  }
  let payload;
  let attempts = 0;
  while (attempts < 2) {
    attempts += 1;
    try {
      payload = await fetchUrl(apiUrl);
      break;
    } catch (error) {
      if (/status 403/i.test(error.message || '') && attempts === 1) {
        profixioApiCache.delete(matchId);
        const result = await getProfixioApiUrl(matchId, detailUrl);
        apiUrl = result.apiUrl;
        playUrl = result.playUrl;
        if (!apiUrl) {
          payload = null;
          break;
        }
        continue;
      }
      console.error(`[matcher] profixio score fetch failed for ${matchId}`, error);
      payload = null;
      break;
    }
  }
  if (!payload) {
    const result = { score: null, playUrl };
    profixioScoreCache.set(matchId, { fetchedAt: now, result });
    return result;
  }
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    console.error(`[matcher] profixio score parse failed for ${matchId}`, error);
    const result = { score: null, playUrl };
    profixioScoreCache.set(matchId, { fetchedAt: now, result });
    return result;
  }
  const gamestate = parsed?.gamestate;
  const score = gamestate?.currentScore;
  const homeGoals = Number(score?.homeGoals);
  const awayGoals = Number(score?.awayGoals);
  const hasScore = Number.isFinite(homeGoals) && Number.isFinite(awayGoals);
  const scoreResult = hasScore ? `${homeGoals}–${awayGoals}` : null;
  
  // Check if match has ended - Profixio uses status field or we can check if game is finished
  // Common statuses: "finished", "ended", "completed" or check gamestate.ended
  const status = (gamestate?.status || '').toLowerCase();
  const matchEnded = gamestate?.ended === true || 
                     status.includes('finish') || 
                     status.includes('ended') || 
                     status.includes('slutspelad') ||
                     status.includes('avslutad');
  
  // Extract match feed/timeline (goals, timeouts, penalties, etc.)
  const matchContextHome = matchContext?.homeTeam || null;
  const matchContextAway = matchContext?.awayTeam || null;
  const homeNameNormalized = matchContextHome ? normalizeName(matchContextHome) : null;
  const awayNameNormalized = matchContextAway ? normalizeName(matchContextAway) : null;

  let matchFeed = null;
  let scoreTimeline = null;
  let playerStats = null;
  let eventSummary = null;
  let teamStats = null;
  let lineupSummary = null;
  let lastEventAt = null;

  if (parsed) {
    const possibleTimelines = [
      parsed.timeline,
      parsed.events,
      parsed.matchEvents,
      parsed.gamestate?.timeline,
      parsed.gamestate?.events,
      parsed.feed,
    ];

    let timeline = null;
    for (const tl of possibleTimelines) {
      if (tl && Array.isArray(tl) && tl.length > 0) {
        timeline = tl;
        break;
      }
    }

    if (timeline) {
      const teamStatsMap = new Map();
      const playerMap = new Map();
      const timeoutEvents = [];
      const penaltyEvents = [];
      const cardEvents = [];
      const sevenMeterDetails = [];
      const scoreEvents = [];
      const teamIdToName = new Map();

      let goalsCount = 0;
      let assistsCount = 0;
      let suspensionCount = 0;
      let firstGoal = null;
      let lastGoal = null;

      const ensureTeamStats = (teamName, teamId) => {
        const key = teamId || teamName || `team-${teamStatsMap.size}`;
        if (!teamStatsMap.has(key)) {
          const normalized = teamName ? normalizeName(teamName) : null;
          let side = null;
          if (normalized && homeNameNormalized && normalized.includes(homeNameNormalized)) {
            side = 'home';
          } else if (normalized && awayNameNormalized && normalized.includes(awayNameNormalized)) {
            side = 'away';
          }
          teamStatsMap.set(key, {
            teamId: teamId || null,
            teamName: teamName || null,
            side,
            goals: 0,
            assists: 0,
            penalties: 0,
            suspensions: 0,
            timeouts: 0,
            cards: { yellow: 0, red: 0, blue: 0 },
            sevenMeters: { awarded: 0, goals: 0, misses: 0 },
          });
        }
        return teamStatsMap.get(key);
      };

      const ensurePlayer = (info) => {
        const key = info.playerId ? `id:${info.playerId}` : `name:${normalizeName(info.name || `${info.teamName || 'unknown'}-${info.number || '0'}`)}`;
        if (!playerMap.has(key)) {
          const normalizedTeam = info.teamName ? normalizeName(info.teamName) : null;
          let side = null;
          if (normalizedTeam && homeNameNormalized && normalizedTeam.includes(homeNameNormalized)) {
            side = 'home';
          } else if (normalizedTeam && awayNameNormalized && normalizedTeam.includes(awayNameNormalized)) {
            side = 'away';
          }
          playerMap.set(key, {
            playerId: info.playerId || null,
            name: info.name || null,
            number: info.number || null,
            teamName: info.teamName || null,
            teamId: info.teamId || null,
            side,
            goals: 0,
            goalTimes: [],
            assists: 0,
            assistTimes: [],
            suspensions: 0,
            suspensionTimes: [],
            sevenMeterGoals: 0,
            sevenMeterMisses: 0,
            sevenMeterTimes: [],
            cards: [],
            timeoutsCalled: 0,
            lastEvent: null,
          });
        }
        return playerMap.get(key);
      };

      matchFeed = [];

      for (const event of timeline) {
        const typeRaw = event.eventTypeName || event.eventType || event.description || '';
        const type = typeof typeRaw === 'string' ? typeRaw.trim() : '';
        const typeLower = type.toLowerCase();
        const time = event.displayGameTime || event.gameTime || event.time || null;
        const teamName = event.teamName || event.team || null;
        const teamId = event.teamId || null;
        const playerName = event.person?.name || event.playerName || event.player || null;
        const playerNumber = event.person?.number || event.playerNumber || event.shirtNumber || event.number || null;
        const playerId = event.person?.personId || event.person?.id || event.playerId || null;
        const assistName = event.assistPlayerName || event.assist || event.goals?.assistedBy?.name || event.goals?.assistedBy || null;
        const assistNumber = event.assistNumber || event.goals?.assistedBy?.shirtNumber || null;
        const assistId = event.goals?.assistedBy?.personId || null;

        if (teamId && teamName) {
          teamIdToName.set(teamId, teamName);
        }

        const cleaned = {
          time: time || undefined,
          type: type || undefined,
          team: teamName || undefined,
          player: playerName || undefined,
          playerNumber: playerNumber || undefined,
          playerId: playerId || undefined,
          assist: assistName || undefined,
          assistNumber: assistNumber || undefined,
          description: event.description || event.comment || undefined,
          homeScore: event.currentScore?.home ?? undefined,
          awayScore: event.currentScore?.away ?? undefined,
          period: event.period ?? undefined,
          eventTypeId: event.eventTypeId ?? undefined,
          teamId: teamId ?? undefined,
          isTeamEvent: event.isTeamEvent === true ? true : undefined,
        };

        if (cleaned.homeScore !== undefined && cleaned.awayScore !== undefined) {
          cleaned.score = `${cleaned.homeScore}–${cleaned.awayScore}`;
        }

        // Only push events that carry meaningful info
        if (cleaned.description || cleaned.time || cleaned.score || cleaned.player) {
          matchFeed.push(cleaned);
        }

        // Build score timeline
        if (event.currentScore && Number.isFinite(event.currentScore.home) && Number.isFinite(event.currentScore.away)) {
          scoreEvents.push({
            time: time || null,
            period: event.period ?? null,
            team: teamName || null,
            eventType: type || null,
            homeScore: Number(event.currentScore.home),
            awayScore: Number(event.currentScore.away),
          });
        }

        // Track teams/players
        const teamMeta = teamName || teamId ? ensureTeamStats(teamName, teamId) : null;

        const updateLastEvent = (entry) => {
          if (!entry) return;
          const timestamp = event.startedAt || event.created_at || null;
          if (timestamp) {
            entry.lastEvent = timestamp;
          }
        };

        const registerPlayer = () =>
          playerName
            ? ensurePlayer({ playerId, name: playerName, number: playerNumber, teamName, teamId })
            : null;

        const isGoalEvent = event.eventTypeId === 192 || typeLower.includes('mål');
        const isTimeoutEvent = event.eventTypeId === 202 || event.timeout === true || typeLower.includes('timeout');
        const isPenaltyEvent =
          typeLower.includes('utvisning') ||
          typeLower.includes('bestraffning') ||
          typeLower.includes('tvåmin') ||
          typeLower.includes('2 min') ||
          typeLower.includes('suspension');
        const isCardEvent =
          typeLower.includes('gult kort') ||
          typeLower.includes('rött kort') ||
          typeLower.includes('blått kort') ||
          typeLower.includes('varning');
        const isSevenMeterRelated =
          typeLower.includes('7-m') || typeLower.includes('straff') || event.eventTypeId === 193;

        if (isGoalEvent) {
          goalsCount += 1;
          if (teamMeta) {
            teamMeta.goals += 1;
          }
          const playerEntry = registerPlayer();
          if (playerEntry) {
            playerEntry.goals += Number.isFinite(event.goals) ? Number(event.goals) : 1;
            if (time) {
              playerEntry.goalTimes.push(time);
            }
            updateLastEvent(playerEntry);
          }

          const goalSnapshot = {
            time,
            team: teamName,
            player: playerName,
            score: event.currentScore ? `${event.currentScore.home}–${event.currentScore.away}` : null,
          };
          if (!lastGoal) {
            lastGoal = goalSnapshot;
          }
          firstGoal = goalSnapshot;
        }

        if (assistName) {
          assistsCount += 1;
          const assisterEntry = ensurePlayer({
            playerId: assistId,
            name: assistName,
            number: assistNumber,
            teamName,
            teamId,
          });
          if (assisterEntry) {
            assisterEntry.assists += 1;
            if (time) assisterEntry.assistTimes.push(time);
            if (teamMeta) {
              teamMeta.assists += 1;
            }
            updateLastEvent(assisterEntry);
          }
        }

        if (isTimeoutEvent) {
          timeoutEvents.push({
            time,
            team: teamName || null,
            period: event.period ?? null,
          });
          if (teamMeta) {
            teamMeta.timeouts += 1;
          }
        }

        if (isPenaltyEvent) {
          suspensionCount += 1;
          if (teamMeta) {
            teamMeta.penalties += 1;
            teamMeta.suspensions += 1;
          }
          const playerEntry = registerPlayer();
          if (playerEntry) {
            playerEntry.suspensions += 1;
            if (time) playerEntry.suspensionTimes.push(time);
            updateLastEvent(playerEntry);
          }
          penaltyEvents.push({
            time,
            team: teamName || null,
            player: playerName || null,
            number: playerNumber || null,
            description: event.description || event.comment || null,
            eventTypeId: event.eventTypeId || null,
          });
        }

        if (isCardEvent) {
          let color = null;
          if (typeLower.includes('gult')) color = 'yellow';
          else if (typeLower.includes('rött')) color = 'red';
          else if (typeLower.includes('blått')) color = 'blue';
          if (color) {
            if (teamMeta) {
              teamMeta.cards[color] += 1;
            }
          }
          const playerEntry = registerPlayer();
          const cardRecord = {
            time,
            team: teamName || null,
            player: playerName || null,
            number: playerNumber || null,
            color,
            description: event.description || event.comment || null,
          };
          if (playerEntry) {
            playerEntry.cards.push(cardRecord);
            updateLastEvent(playerEntry);
          }
          cardEvents.push(cardRecord);
        }

        if (isSevenMeterRelated) {
          const detail = {
            time,
            team: teamName || null,
            player: playerName || null,
            description: event.description || event.comment || type || null,
          };
          if (typeLower.includes('tilldömd') || event.eventTypeId === 193) {
            detail.outcome = 'awarded';
            if (teamMeta) {
              teamMeta.sevenMeters.awarded += 1;
            }
          } else if (typeLower.includes('miss')) {
            detail.outcome = 'miss';
            if (teamMeta) {
              teamMeta.sevenMeters.misses += 1;
            }
            const playerEntry = registerPlayer();
            if (playerEntry) {
              playerEntry.sevenMeterMisses += 1;
              playerEntry.sevenMeterTimes.push(time);
              updateLastEvent(playerEntry);
            }
          } else if (typeLower.includes('mål')) {
            detail.outcome = 'goal';
            if (teamMeta) {
              teamMeta.sevenMeters.goals += 1;
            }
            const playerEntry = registerPlayer();
            if (playerEntry) {
              playerEntry.sevenMeterGoals += 1;
              playerEntry.sevenMeterTimes.push(time);
              updateLastEvent(playerEntry);
            }
          }
          sevenMeterDetails.push(detail);
        }

        if (playerName) {
          const playerEntry = registerPlayer();
          updateLastEvent(playerEntry);
        }

        // Track last event timestamp for match meta
        if (event.startedAt || event.created_at) {
          lastEventAt = event.startedAt || event.created_at;
        }
      }

      if (matchFeed.length > 0) {
        matchFeed.reverse();
        console.log(`[matcher] Extracted ${matchFeed.length} timeline events for match ${matchId}`);
      } else {
        matchFeed = null;
      }

      if (scoreEvents.length > 0) {
        let previousLeader = null;
        scoreTimeline = scoreEvents
          .slice()
          .reverse()
          .map((entry) => {
            let leader = null;
            let goalDifference = null;
            if (Number.isFinite(entry.homeScore) && Number.isFinite(entry.awayScore)) {
              if (entry.homeScore > entry.awayScore) {
                leader = matchContextHome || 'home';
                goalDifference = entry.homeScore - entry.awayScore;
              } else if (entry.awayScore > entry.homeScore) {
                leader = matchContextAway || 'away';
                goalDifference = entry.awayScore - entry.homeScore;
              } else {
                leader = 'draw';
                goalDifference = 0;
              }
            }
            const record = {
              time: entry.time,
              period: entry.period,
              team: entry.team,
              eventType: entry.eventType,
              homeScore: entry.homeScore,
              awayScore: entry.awayScore,
              leader,
              goalDifference,
            };
            record.leadChange = leader !== null && leader !== 'draw' && leader !== previousLeader;
            previousLeader = leader;
            return record;
          });
      }

      const players = Array.from(playerMap.values());
      if (players.length > 0) {
        const sortByDesc = (field) => (a, b) => {
          if (b[field] !== a[field]) return b[field] - a[field];
          return (a.name || '').localeCompare(b.name || '');
        };

        playerStats = {
          players,
          topScorers: players
            .filter((p) => p.goals > 0)
            .sort(sortByDesc('goals')),
          playmakers: players
            .filter((p) => p.assists > 0)
            .sort(sortByDesc('assists')),
          penalties: players
            .filter((p) => p.suspensions > 0 || p.cards.length > 0)
            .sort(sortByDesc('suspensions')),
          sevenMeters: players
            .filter((p) => p.sevenMeterGoals > 0 || p.sevenMeterMisses > 0)
            .sort((a, b) => b.sevenMeterGoals - a.sevenMeterGoals || b.sevenMeterMisses - a.sevenMeterMisses),
        };
      }

      if (teamStatsMap.size > 0) {
        const statsArray = Array.from(teamStatsMap.values()).filter(
          (entry) => entry.teamName || entry.teamId,
        );
        if (statsArray.length > 0) {
          teamStats = statsArray;
        }
      }

      eventSummary = {
        totalEvents: timeline.length,
        goals: goalsCount,
        assists: assistsCount,
        penalties: penaltyEvents.length,
        suspensions: suspensionCount,
        timeouts: timeoutEvents.length,
        cards: cardEvents.length,
        sevenMeters: {
          awarded: sevenMeterDetails.filter((d) => d.outcome === 'awarded').length,
          goals: sevenMeterDetails.filter((d) => d.outcome === 'goal').length,
          misses: sevenMeterDetails.filter((d) => d.outcome === 'miss').length,
        },
        firstGoal,
        lastGoal,
        timeoutsByTeam: timeoutEvents.reduce((acc, item) => {
          if (!item.team) return acc;
          acc[item.team] = (acc[item.team] || 0) + 1;
          return acc;
        }, {}),
        cardsByColor: cardEvents.reduce(
          (acc, item) => {
            if (!item.color) return acc;
            acc[item.color] = (acc[item.color] || 0) + 1;
            return acc;
          },
          { yellow: 0, red: 0, blue: 0 },
        ),
        timeoutEvents,
        penaltyEvents,
        cardEvents,
        sevenMeterDetails,
        lastEventAt,
      };

      // Build lineup summary from response if available
      if (parsed.lineup && typeof parsed.lineup === 'object') {
        const lineupBuckets = { home: [], away: [], unknown: [] };
        for (const value of Object.values(parsed.lineup)) {
          if (!value || typeof value !== 'object') continue;
          const teamId = value.webTeamId || value.teamid || null;
          const teamName =
            (teamId && teamIdToName.get(teamId)) ||
            (value.team || value.teamName) ||
            null;
          const normalizedTeam = teamName ? normalizeName(teamName) : null;
          let bucket = 'unknown';
          if (normalizedTeam && homeNameNormalized && normalizedTeam.includes(homeNameNormalized)) {
            bucket = 'home';
          } else if (normalizedTeam && awayNameNormalized && normalizedTeam.includes(awayNameNormalized)) {
            bucket = 'away';
          } else if (teamName && /harnosand|härnösand/i.test(teamName) && matchContext.isHome !== undefined) {
            bucket = matchContext.isHome ? 'home' : 'away';
          }

          const player = {
            id: value.personId || value.id || null,
            name: value.name || null,
            number: value.number || null,
            position: value.abr || value.type || null,
            isCaptain: Boolean(value.isCaptain),
            isKeeper: Boolean(value.isKeeper),
            starter: Boolean(value.starter),
            played: value.played === true,
            addedManually: value.addedManually === true ? true : undefined,
            foulCount: Number.isFinite(value.foulCount) ? value.foulCount : undefined,
            foulLetters: value.foulLetters || undefined,
          };

          // Clean undefined fields
          for (const key of Object.keys(player)) {
            if (player[key] === undefined || player[key] === null) {
              delete player[key];
            }
          }

          if (player.name) {
            lineupBuckets[bucket].push(player);
          }
        }

        const cleanedBuckets = {};
        for (const [bucket, playersInBucket] of Object.entries(lineupBuckets)) {
          if (playersInBucket.length === 0) continue;
          playersInBucket.sort((a, b) => {
            const numA = parseInt(a.number, 10);
            const numB = parseInt(b.number, 10);
            if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
              return numA - numB;
            }
            return (a.name || '').localeCompare(b.name || '');
          });
          cleanedBuckets[bucket] = playersInBucket;
        }

        if (Object.keys(cleanedBuckets).length > 0) {
          lineupSummary = cleanedBuckets;
        }
      }
    } else {
      console.log(`[matcher] No timeline/events found for match ${matchId}`);
    }
  }
  
  const result = {
    score: scoreResult,
    playUrl,
    matchEnded,
    matchFeed,
    scoreTimeline,
    playerStats,
    eventSummary,
    teamStats,
    lineup: lineupSummary,
    lastEventAt,
    profixioSnapshotAt: new Date().toISOString(),
  };
  profixioScoreCache.set(matchId, { fetchedAt: now, result });
  return result;
}

async function applyProfixioResults(matches) {
  if (!Array.isArray(matches) || matches.length === 0) return;
  const timestamps = matches
    .map((match) => parseEventTimestamp(match.date, match.time))
    .filter((value) => Number.isFinite(value));
  if (!timestamps.length) return;
  timestamps.sort((a, b) => a - b);
  const earliest = timestamps[0];
  const latest = timestamps[timestamps.length - 1];
  const fromDate = shiftDate(new Date(earliest), -24 * 60 * 60 * 1000);
  const toDate = shiftDate(new Date(latest), 24 * 60 * 60 * 1000);
  const profixioEntries = await fetchProfixioMatchesRange(fromDate, toDate);
  if (!profixioEntries.length) {
    console.log('[matcher] No Profixio entries to match against');
    return;
  }
  
  console.log(`[matcher] Attempting to match ${matches.length} laget.se matches with ${profixioEntries.length} Profixio entries`);
  
  // Log first few of each for debugging
  if (matches.length > 0 && profixioEntries.length > 0) {
    const sampleMatch = matches[0];
    const sampleProfixio = profixioEntries[0];
    console.log(`[matcher] Sample laget.se: ${sampleMatch.date} ${sampleMatch.time} vs ${sampleMatch.opponent}`);
    console.log(`[matcher] Sample Profixio: ${sampleProfixio.date} ${sampleProfixio.time} ${sampleProfixio.isHome ? 'home' : 'away'} vs ${sampleProfixio.opponentName}`);
  }
  
  const entryMap = new Map();
  for (const entry of profixioEntries) {
    const key = createMatchKey(entry.date, entry.time, entry.isHome, entry.opponentNorm);
    if (!entryMap.has(key)) {
      entryMap.set(key, entry);
    }
  }
  
  let matchedCount = 0;
  let playUrlsAdded = 0;
  const now = Date.now();
  const concurrency = 5;
  for (let i = 0; i < matches.length; i += concurrency) {
    const batch = matches.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (match) => {
        const opponentInfo = parseOpponentField(match.opponent);
        if (!opponentInfo.name || opponentInfo.isHome === null) return;
        const normalizedOpponent = normalizeName(opponentInfo.name);
        const key = createMatchKey(match.date, match.time, opponentInfo.isHome, normalizedOpponent);
        let entry = entryMap.get(key);
        
        // If exact match not found, try fuzzy matching (same date, home/away, similar opponent)
        if (!entry) {
          entry = profixioEntries.find(
            (candidate) =>
              candidate.date === match.date &&
              candidate.isHome === opponentInfo.isHome &&
              candidate.opponentNorm === normalizedOpponent,
          );
          
          // Even more fuzzy: same date and home/away, ignore time differences up to 30 min
          if (!entry) {
            const matchTime = match.time || '';
            entry = profixioEntries.find(
              (candidate) => {
                if (candidate.date !== match.date) return false;
                if (candidate.isHome !== opponentInfo.isHome) return false;
                
                // Check if opponent names are similar (contains or partial match)
                const oppWords = normalizedOpponent.split(/\s+/);
                const candWords = candidate.opponentNorm.split(/\s+/);
                const overlap = oppWords.some(w => candWords.some(c => c.includes(w) || w.includes(c)));
                if (!overlap) return false;
                
                // Check time is within 30 minutes
                if (matchTime && candidate.time) {
                  const [mh, mm] = matchTime.split(':').map(Number);
                  const [ch, cm] = candidate.time.split(':').map(Number);
                  const mMinutes = mh * 60 + mm;
                  const cMinutes = ch * 60 + cm;
                  if (Math.abs(mMinutes - cMinutes) > 30) return false;
                }
                
                return true;
              }
            );
          }
          
          if (entry) entryMap.set(key, entry);
        }

        // Always ensure playUrl exists (initialize if missing)
        if (!('playUrl' in match)) {
          match.playUrl = null;
        }

        // If we have a matching Profixio entry
        if (entry) {
          matchedCount++;
          
          // Get results and playUrl from Profixio
          const matchTimestamp = parseEventTimestamp(entry.date, entry.time);
          if (Number.isFinite(matchTimestamp)) {
            const matchHasStarted = now >= matchTimestamp;
            
            // Only fetch score if match is within lookahead window or has already started
            if (matchTimestamp <= now + PROFIXIO_RESULT_LOOKAHEAD_MS || matchHasStarted) {
              const result = await fetchProfixioScore(entry.matchId, entry.detailUrl);
              
              if (result) {
                // Store Profixio's matchEnded flag (will be used in setMatchStatus)
                if (result.matchEnded) {
                  match.profixioMatchEnded = true;
                }
                
                // Handle score - but only accept scores for matches that have started
                if (result.score !== null) {
                  if (!matchHasStarted) {
                    // Match hasn't started yet - don't set any score
                    // Leave result as null
                  } else if (result.score === '0–0' && now - matchTimestamp > UNPUBLISHED_THRESHOLD_MS) {
                    // Match finished a while ago but still shows 0-0, probably not published
                    match.result = 'Inte publicerat';
                  } else {
                    // Match has started or finished, accept the score
                    match.result = result.score;
                  }
                }
                // Note: If result.score is null, we don't set a default here.
                // The global markStartedMatches() will handle it after all Profixio matching is done.
                
                // Handle playUrl from detail page (this is the most accurate source)
                if (result.playUrl) {
                  match.playUrl = result.playUrl;
                  playUrlsAdded++;
                }
                
                // Store match feed/timeline if available
                // Only store feed once match has started and has events
                if (result.matchFeed && Array.isArray(result.matchFeed) && result.matchFeed.length > 0) {
                  // Enrich the match feed with team context
                  const enrichedFeed = result.matchFeed.map(event => {
                    const enriched = { ...event };
                    
                    // Add which team scored based on score progression
                    if (event.type === 'Mål' || event.eventTypeId === 2) {
                      // Check if homeScore or awayScore increased
                      if (event.homeScore && event.awayScore) {
                        // Determine who scored by comparing with team
                        if (event.team) {
                          enriched.scoringTeam = event.team;
                          enriched.isHomeGoal = match.isHome ? 
                            event.team.includes('Gimonäs') : 
                            !event.team.includes('Gimonäs');
                        }
                      }
                    }
                    
                    return enriched;
                  });
                  
                  match.matchFeed = enrichedFeed;
                  console.log(`[matcher] Stored match feed for ${match.date} ${match.time} ${match.opponent} (${enrichedFeed.length} events)`);
                }
                // DON'T set matchFeed to null - preserve any existing feed data!
                // If Profixio times out or doesn't return data, we want to keep the old feed
              }
            }

            // ALWAYS try to get playUrl from entry list view (even for future matches)
            // Fallback: Try to get play URL from the entry list view (only if it's handbollplay and we don't already have one)
            if (!match.playUrl && entry.playUrl && typeof entry.playUrl === 'string') {
              try {
                const u = new URL(entry.playUrl);
                if (u.hostname && u.hostname.toLowerCase().endsWith('handbollplay.se')) {
                  match.playUrl = entry.playUrl.split('?')[0];
                  playUrlsAdded++;
                }
              } catch (e) {
                // ignore invalid
              }
            }
            
            // Additional fallback: If still no playUrl, try to extract from detail page HTML
            if (!match.playUrl && entry.detailUrl) {
              try {
                const detailHtml = await fetchUrl(entry.detailUrl);
                const urlPatterns = [
                  /href="(https:\/\/handbollplay\.se\/[^"]+?)(?:\?[^\"]*)?"/,
                  /href="(https:\/\/(?:[^.]+\.)?streaming[^\"]+?)(?:\?[^\"]*)?"/,
                  /href="(https:\/\/(?:play|live|video|stream)\.[^\"]+?)(?:\?[^\"]*)?"/
                ];

                for (const pattern of urlPatterns) {
                  const urlMatch = detailHtml.match(pattern);
                  if (urlMatch) {
                    try {
                      const url = new URL(urlMatch[1].split('?')[0]);
                      if (url.hostname && url.hostname.toLowerCase().endsWith('handbollplay.se')) {
                        match.playUrl = url.toString();
                        playUrlsAdded++;
                        break;
                      }
                    } catch (e) {
                      continue;
                    }
                  }
                }
              } catch (error) {
                // Silently ignore detail page fetch errors
              }
            }
          }
        }
      }),
    );
  }
  
  console.log(`[matcher] Profixio matching complete: matched ${matchedCount} entries, added ${playUrlsAdded} playUrls`);
}

function markStartedMatches(matches) {
  const now = Date.now();
  for (const match of matches) {
    if (!match) continue;
    
    // If result is already set, skip
    if (match.result !== null && match.result !== undefined) continue;
    
    // Check if match has started
    const timestamp = parseEventTimestamp(match.date, match.time);
    if (!Number.isFinite(timestamp)) continue;
    
    const matchHasStarted = now >= timestamp;
    if (matchHasStarted) {
      // Match has started but no result from Profixio - set default score
      match.result = '0–0';
    }
  }
}

function markUnpublishedResults(matches) {
  const now = Date.now();
  for (const match of matches) {
    if (!match || typeof match.result !== 'string') continue;
    const trimmed = match.result.trim();
    if (trimmed !== '0–0') continue;
    const timestamp = parseEventTimestamp(match.date, match.time);
    if (!Number.isFinite(timestamp)) continue;
    if (now - timestamp > UNPUBLISHED_THRESHOLD_MS) {
      match.result = 'Inte publicerat';
    }
  }
}

function setMatchStatus(matches) {
  const now = Date.now();
  // Average handball match duration: ~60 minutes, plus 30 min buffer
  const MATCH_DURATION_MS = 90 * 60 * 1000; // 90 minutes
  const ZERO_SCORE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes - if "0-0" for this long, likely finished
  
  for (const match of matches) {
    if (!match) continue;
    
    // Parse result into homeScore and awayScore
    if (match.result && typeof match.result === 'string' && match.result.includes('–')) {
      const scoreParts = match.result.split('–').map(s => s.trim());
      if (scoreParts.length === 2) {
        const home = parseInt(scoreParts[0], 10);
        const away = parseInt(scoreParts[1], 10);
        if (!isNaN(home) && !isNaN(away)) {
          match.homeScore = home;
          match.awayScore = away;
          
          // Calculate goal difference
          match.goalDifference = match.isHome ? (home - away) : (away - home);
          
          // Determine match outcome from Gimonäs perspective
          if (match.isHome) {
            if (home > away) match.outcome = 'win';
            else if (home < away) match.outcome = 'loss';
            else match.outcome = 'draw';
          } else {
            if (away > home) match.outcome = 'win';
            else if (away < home) match.outcome = 'loss';
            else match.outcome = 'draw';
          }
        }
      }
    }
    
    // Add match timing information
    const timestamp = parseEventTimestamp(match.date, match.time);
    if (Number.isFinite(timestamp)) {
      const matchHasStarted = now >= timestamp;
      const timeSinceStart = now - timestamp;
      const matchEndTime = timestamp + MATCH_DURATION_MS;
      
      // Add relative time info
      if (!matchHasStarted) {
        const timeUntilMatch = timestamp - now;
        const hoursUntil = Math.floor(timeUntilMatch / (60 * 60 * 1000));
        const daysUntil = Math.floor(hoursUntil / 24);
        
        if (daysUntil > 0) {
          match.timeUntil = `${daysUntil} day${daysUntil > 1 ? 's' : ''}`;
        } else if (hoursUntil > 0) {
          match.timeUntil = `${hoursUntil} hour${hoursUntil > 1 ? 's' : ''}`;
        } else {
          const minutesUntil = Math.floor(timeUntilMatch / (60 * 1000));
          match.timeUntil = `${minutesUntil} minute${minutesUntil > 1 ? 's' : ''}`;
        }
      } else if (matchHasStarted && now < matchEndTime) {
        // Match is live
        const elapsedMinutes = Math.floor(timeSinceStart / (60 * 1000));
        match.elapsedMinutes = elapsedMinutes;
      }
    }
    
    // Check if Profixio explicitly marked this match as ended
    if (match.profixioMatchEnded) {
      match.matchStatus = 'finished';
      // Clean up the internal flag (don't expose it in JSON)
      delete match.profixioMatchEnded;
      continue;
    }
    
    // SMART LOGIC: Don't assume a score means "finished"!
    // A live match can have scores like "10-15" while still being played.
    // Only mark as finished if:
    // 1. Match feed has "Matchen är slut" event, OR
    // 2. Match started >70 minutes ago (past typical match duration), OR
    // 3. Score is published AND match started >45 minutes ago (likely in second half or finished)
    
    const matchHasRealScore = match.result && 
        match.result !== 'null' && 
        match.result !== '0–0' && 
        match.result !== 'Inte publicerat' &&
        match.result.includes('–');
    
    // Check if match feed indicates match is over
    const matchFeedIndicatesFinished = match.matchFeed && 
        Array.isArray(match.matchFeed) && 
        match.matchFeed.length > 0 &&
        match.matchFeed.some(event => 
          event.type === 'Matchen är slut' || 
          event.eventTypeId === 189 // Match ended event ID
        );
    
    if (Number.isFinite(timestamp)) {
      const matchHasStarted = now >= timestamp;
      const timeSinceStart = now - timestamp;
      const TYPICAL_MATCH_DURATION = 70 * 60 * 1000; // 70 minutes (2x30min + halftime + buffer)
      const LIKELY_SECOND_HALF = 45 * 60 * 1000; // 45 minutes (past halftime)
      
      // Match is definitely finished if:
      if (matchFeedIndicatesFinished) {
        match.matchStatus = 'finished';
        continue;
      }
      
      // Match is likely finished if it has a score AND started >70 min ago
      if (matchHasRealScore && matchHasStarted && timeSinceStart > TYPICAL_MATCH_DURATION) {
        match.matchStatus = 'finished';
        continue;
      }
      
      // DON'T mark as finished just because there's a score - it might still be live!
    }
    
    // Special case: "Inte publicerat" means match finished but score not available
    if (match.result === 'Inte publicerat') {
      match.matchStatus = 'finished';
      continue;
    }
    
    if (!Number.isFinite(timestamp)) {
      match.matchStatus = 'upcoming';
      continue;
    }
    
    const matchHasStarted = now >= timestamp;
    const timeSinceStart = now - timestamp;
    const matchEndTime = timestamp + MATCH_DURATION_MS;
    const matchHasEnded = now >= matchEndTime;
    
    // If match shows "0–0" for more than 30 minutes, it's likely finished
    // (either the game ended with no score updates, or it wasn't played)
    if (match.result === '0–0' && timeSinceStart > ZERO_SCORE_TIMEOUT_MS) {
      match.matchStatus = 'finished';
      continue;
    }
    
    if (!matchHasStarted) {
      match.matchStatus = 'upcoming';
    } else if (matchHasStarted && !matchHasEnded) {
      // Match is currently being played
      match.matchStatus = 'live';
    } else {
      // Match ended time-wise (>90 min) but still shows "0–0" or null
      // Probably not actually played or waiting for results
      match.matchStatus = 'live';
    }
  }
}

function splitMatchesForCache(matches) {
  const now = Date.now();
  const current = [];
  const old = [];

  for (const source of matches) {
    if (!source || typeof source !== 'object') continue;
    const match = { ...source };
    const timestamp = parseEventTimestamp(match.date, match.time);

    computeTimeFields(match, timestamp, now);

    const stayCurrent = shouldStayInCurrent(match, timestamp, now);
    if (stayCurrent) {
      current.push(match);
      continue;
    }

    const ended = hasMatchEnded(match, timestamp, now);
    if (ended) {
      old.push(match);
      continue;
    }

    // Default to current if we cannot confidently mark as finished
    current.push(match);
  }

  current.sort((a, b) => {
    const tsA = parseEventTimestamp(a.date, a.time) || 0;
    const tsB = parseEventTimestamp(b.date, b.time) || 0;
    return tsA - tsB;
  });

  old.sort((a, b) => {
    const tsA = parseEventTimestamp(a.date, a.time) || 0;
    const tsB = parseEventTimestamp(b.date, b.time) || 0;
    return tsB - tsA;
  });

  return { current, old };
}

async function ensureCacheDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function readMatchesFile(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((match) => ({ ...match }));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`[matcher] failed to read ${path.basename(filePath)}`, error);
    }
  }
  return [];
}

async function loadCacheFromDisk() {
  try {
    const matchesFromDisk = await readMatchesFile(MATCHES_FILE);
    if (matchesFromDisk.length > 0) {
      setMatchStatus(matchesFromDisk);
      const { current, old } = splitMatchesForCache(matchesFromDisk);
      latestMatches = [...current, ...old];
      latestCurrentMatches = current;
      latestOldMatches = old;
      return { current, old };
    }

    if (latestMatches.length > 0 || latestCurrentMatches.length > 0 || latestOldMatches.length > 0) {
      return { current: latestCurrentMatches, old: latestOldMatches };
    }
  } catch (error) {
    console.error('[matcher] failed to read cache from disk', error);
  }
  return null;
}

async function loadExistingMatches() {
  try {
    const matchesFromDisk = await readMatchesFile(MATCHES_FILE);
    if (matchesFromDisk.length > 0) {
      setMatchStatus(matchesFromDisk);
      const { current, old } = splitMatchesForCache(matchesFromDisk);
      return [...current, ...old];
    }

    if (latestMatches.length > 0) {
      return [...latestMatches];
    }
  } catch (error) {
    console.error('[matcher] failed to read existing matches', error);
  }
  return [];
}

async function loadExistingCurrentMatches() {
  const matches = await loadExistingMatches();
  const { current } = splitMatchesForCache(matches);
  return current;
}

async function loadExistingOldMatches() {
  const matches = await loadExistingMatches();
  const { old } = splitMatchesForCache(matches);
  return old;
}

function buildCalendarUrl(year, month) {
  const params = new URLSearchParams({
    Year: String(year),
    Month: String(month),
    PrintMode: 'False',
    SiteType: 'Club',
    Visibility: '2',
    types: '6',
  });
  return `${CALENDAR_BASE_URL}?${params.toString()}`;
}

function parseMatchSummaries(html, year, month) {
  const summaries = [];
  const sections = html.split('<li class="fullCalendar__day');

  for (let i = 1; i < sections.length; i += 1) {
    const section = sections[i];
    const dayMatch = section.match(/data-day="(\d+)"/);
    if (!dayMatch) continue;
    const day = Number(dayMatch[1]);
    if (!Number.isFinite(day)) continue;

    const listMatch = section.match(/<ul class="fullCalendar__list">([\s\S]*?)<\/ul>/);
    if (!listMatch) continue;
    const eventsContent = listMatch[1];

    const eventRegex = /<li class="fullCalendar__item"[^>]*>([\s\S]*?)<\/li>/g;
    let eventMatch;

    while ((eventMatch = eventRegex.exec(eventsContent)) !== null) {
      const block = eventMatch[1];
      const detailMatch = block.match(/data-src="([^"]+)"/);
      if (!detailMatch) continue;
      const detailPath = detailMatch[1];
      const timeMatch = block.match(/<span class="fullCalendar__time(?: [^"]*)?">([^<]+)<\/span>/);
      const rawTime = timeMatch ? decodeHtmlEntities(timeMatch[1]) : '';
      const textMatch = block.match(/<p class="fullCalendar__text">([\s\S]*?)<\/p>/);
      let opponent = '';
      let teamType = '';

      if (textMatch) {
        const textSection = textMatch[1];
        const teamMatch = textSection.match(/<a[^>]*>([^<]+)<\/a>/);
        teamType = teamMatch ? decodeHtmlEntities(teamMatch[1]) : '';
        const opponentRaw = decodeHtmlEntities(
          textSection
            .replace(/<i[^>]*>[\s\S]*?<\/i>/g, '')
            .replace(/<a[\s\S]*<\/a>/g, '')
            .replace(/<[^>]+>/g, '')
            .trim(),
        );
        opponent = opponentRaw;
      }

      summaries.push({
        teamType,
        opponent,
        date: formatDate(year, month, day),
        time: rawTime,
        detailPath,
      });
    }
  }

  return summaries;
}

function parseVenue(html) {
  const match = html.match(/icon-map-marker"><\/i>\s*([^<]+)/);
  return match ? decodeHtmlEntities(match[1]) : null;
}

function parseSeries(html) {
  const match = html.match(/<span class="fullCalendar__infoLabel">Serie:\s*<\/span>\s*([^<]+)/);
  return match ? decodeHtmlEntities(match[1]) : null;
}

function parseInfoUrl(html) {
  const match = html.match(/<a class="fullCalendar__info" href="([^"]+)"/);
  return match ? new URL(match[1], BASE_URL).toString() : null;
}

async function enrichMatch(summary) {
  const detailUrl = new URL(summary.detailPath, BASE_URL).toString();
  const cacheKey = summary.detailPath;
  const now = Date.now();
  const cached = detailCache.get(cacheKey);
  const opponentInfo = parseOpponentField(summary.opponent);

  if (cached && now - cached.fetchedAt < DETAIL_CACHE_TTL_MS) {
    const cachedData = { ...cached.data };
    cachedData.timestamp = summary.timestamp ?? cachedData.timestamp ?? parseEventTimestamp(summary.date, summary.time);
    
    // Add default venue for home matches if no venue is set
    if (!cachedData.venue && opponentInfo.isHome === true) {
      cachedData.venue = DEFAULT_HOME_VENUE;
    }
    return cachedData;
  }

  try {
    const detailHtml = await fetchUrl(detailUrl);
    const venue = parseVenue(detailHtml);
    const series = parseSeries(detailHtml);
    const infoUrl = parseInfoUrl(detailHtml);
    let result = null;

    const finalVenue = venue || (opponentInfo.isHome === true ? DEFAULT_HOME_VENUE : null);

    const matchData = {
      teamType: summary.teamType,
      opponent: summary.opponent,
      date: summary.date,
      time: summary.time,
      venue: finalVenue,
      series: series || null,
      infoUrl: infoUrl || null,
      result: null,
      playUrl: null,
      matchFeed: null,
      timestamp: summary.timestamp ?? parseEventTimestamp(summary.date, summary.time),
      // Enhanced fields
      isHome: opponentInfo.isHome,
      homeTeam: opponentInfo.isHome === true ? 'Gimonäs Umeå IF' : (opponentInfo.name || null),
      awayTeam: opponentInfo.isHome === false ? 'Gimonäs Umeå IF' : (opponentInfo.name || null),
      opponentName: opponentInfo.name || null,
      homeScore: null,
      awayScore: null,
      matchStatus: 'upcoming', // Will be set properly by setMatchStatus
      duration: null,
      attendance: null,
      referee: null
    };
    detailCache.set(cacheKey, { fetchedAt: now, data: { ...matchData } });
    return matchData;
  } catch (error) {
    console.error(`[matcher] failed to fetch details for ${detailUrl}`, error);
    const finalVenue = opponentInfo.isHome === true ? DEFAULT_HOME_VENUE : null;
    return {
      teamType: summary.teamType,
      opponent: summary.opponent,
      date: summary.date,
      time: summary.time,
      venue: finalVenue,
      series: null,
      infoUrl: null,
      result: null,
      playUrl: null,
      matchFeed: null,
      timestamp: summary.timestamp ?? parseEventTimestamp(summary.date, summary.time),
      // Enhanced fields
      isHome: opponentInfo.isHome,
      homeTeam: opponentInfo.isHome === true ? 'Gimonäs Umeå IF' : (opponentInfo.name || null),
      awayTeam: opponentInfo.isHome === false ? 'Gimonäs Umeå IF' : (opponentInfo.name || null),
      opponentName: opponentInfo.name || null,
      homeScore: null,
      awayScore: null,
      matchStatus: 'upcoming',
      duration: null,
      attendance: null,
      referee: null
    };
  }
}

async function enrichMatches(summaries) {
  const results = [];
  const concurrency = 6;
  for (let i = 0; i < summaries.length; i += concurrency) {
    const chunk = summaries.slice(i, i + concurrency);
    const enrichedChunk = await Promise.all(chunk.map((summary) => enrichMatch(summary)));
    results.push(...enrichedChunk);
  }
  return results;
}

async function collectUpcomingSummaries() {
  const now = Date.now();
  const lookupCutoff = now - LOOKBACK_MS;
  const collected = [];
  const seen = new Set();

  for (let offset = -1; offset < MAX_MONTH_LOOKAHEAD && collected.length < MATCH_TARGET_COUNT; offset += 1) {
    const monthAnchor = new Date();
    monthAnchor.setDate(1);
    monthAnchor.setHours(0, 0, 0, 0);
    monthAnchor.setMonth(monthAnchor.getMonth() + offset);
    const year = monthAnchor.getFullYear();
    const month = monthAnchor.getMonth() + 1;
    const url = buildCalendarUrl(year, month);

    let calendarHtml;
    try {
      calendarHtml = await fetchUrl(url);
    } catch (error) {
      console.error(`[matcher] calendar fetch failed for ${year}-${month}`, error);
      continue;
    }

    const monthSummaries = parseMatchSummaries(calendarHtml, year, month);
    for (const summary of monthSummaries) {
      const timestamp = parseEventTimestamp(summary.date, summary.time);
      if (timestamp === null || timestamp < lookupCutoff) continue;
      if (!summary.detailPath || seen.has(summary.detailPath)) continue;
      summary.timestamp = timestamp;
      seen.add(summary.detailPath);
      collected.push(summary);
      if (collected.length >= MATCH_TARGET_COUNT) break;
    }
  }

  collected.sort((a, b) => {
    if (a.timestamp === null && b.timestamp === null) return 0;
    if (a.timestamp === null) return 1;
    if (b.timestamp === null) return -1;
    return a.timestamp - b.timestamp;
  });

  return collected.slice(0, MATCH_TARGET_COUNT);
}

async function enrichProfixioMatch(entry) {
  // Start with basic info from the entry (which already has teamType, series, venue from parseProfixioMatches)
  let series = entry.series;
  let venue = entry.venue || (entry.isHome ? DEFAULT_HOME_VENUE : null);
  let playUrl = entry.playUrl || null;

  // Fetch the detail page ONLY if we're missing critical info
  if (entry.detailUrl && (!series || !playUrl)) {
    try {
      const detailHtml = await fetchUrl(entry.detailUrl);
      
      if (detailHtml) {
        // Extract playUrl from detail page if not already found
        if (!playUrl) {
          const playUrlResult = extractHandbollPlayUrl(detailHtml);
          if (playUrlResult) {
            playUrl = playUrlResult;
          }
        }

        // Extract series from detail page if not already found
        if (!series) {
          const seriesPatterns = [
            /<h2[^>]*class="[^"]*text-xl|text-lg[^"]*"[^>]*>\s*([^<]+?(?:Division|Herr|Dam|Flickor|Pojkar)[^<]*)<\/h2>/i,
            /<a[^>]*href="[^"]*leagueid[^"]*"[^>]*>([^<]+)<\/a>/i,
            /<h1[^>]*>([^<]+?(?:Division|Herr|Dam|Flickor|Pojkar)[^<]*)<\/h1>/i,
            /(?:Serie|League|Turnering):\s*<[^>]*>([^<]+)<\/[^>]*>/i,
          ];

          for (const pattern of seriesPatterns) {
            const match = detailHtml.match(pattern);
            if (match) {
              const extracted = decodeHtmlEntities(match[1]).trim();
              if (extracted && 
                  extracted.length > 3 &&
                  !extracted.toLowerCase().includes('handbollplay') &&
                  !extracted.toLowerCase().includes('profixio')) {
                series = extracted;
                break;
              }
            }
          }
        }

        // Extract venue if not already found
        if (!venue || venue === DEFAULT_HOME_VENUE) {
          const venuePatterns = [
            /<div[^>]*>\s*([^<]*?(?:hall|Hall|arena|Arena|spelhall|Spelhall)[^<]{0,30})<\/div>/gi,
            /(?:Plats|Arena|Hall|Spelhall):\s*<[^>]*>([^<]+)<\/[^>]*>/i,
            /class="[^"]*venue[^"]*"[^>]*>([^<]+)</i,
          ];

          for (const pattern of venuePatterns) {
            pattern.lastIndex = 0;
            const match = detailHtml.match(pattern);
            if (match) {
              const extracted = decodeHtmlEntities(match[1] || match[0]).trim();
              if (extracted && 
                  extracted.length > 5 && 
                  extracted.length < 100 &&
                  /hall|arena/i.test(extracted) &&
                  !extracted.includes('<!--') &&
                  !extracted.includes('class=')) {
                venue = extracted;
                break;
              }
            }
          }
        }
      }
    } catch (error) {
      console.error(`[matcher] detail fetch failed for match ${entry.matchId}:`, error.message);
    }
  }

  const seriesForInference = series || entry.series;
  const inferredTeamType = inferTeamTypeFromSeries(
    seriesForInference,
    entry.homeName,
    entry.awayName,
    entry.isHome
  );
  const finalTeamType =
    entry.teamType && entry.teamType !== DEFAULT_TEAM_TYPE
      ? entry.teamType
      : inferredTeamType;
  const parsedTimestamp = parseEventTimestamp(entry.date, entry.time);
  const timestampMs = Number.isFinite(parsedTimestamp)
    ? parsedTimestamp
    : (entry.timestampSeconds ? entry.timestampSeconds * 1000 : null);

  // Return enriched match data
  return {
    teamType: finalTeamType,
    opponent: entry.opponent || (entry.isHome ? `${entry.opponentName} (hemma)` : `${entry.opponentName} (borta)`),
    date: entry.date,
    time: entry.time,
    venue: sanitizeTextValue(entry.venue || venue) || (entry.isHome ? DEFAULT_HOME_VENUE : null),
    series: sanitizeTextValue(entry.series || series),
    infoUrl: entry.infoUrl || entry.detailUrl,
    result: null,
    playUrl: entry.playUrl || playUrl,
    matchFeed: null,
    timestamp: timestampMs,
    matchId: entry.matchId,
    detailUrl: entry.detailUrl,
    // Enhanced fields
    isHome: entry.isHome,
    homeTeam: entry.homeName || (entry.isHome ? 'Gimonäs Umeå IF' : entry.opponentName),
    awayTeam: entry.awayName || (entry.isHome ? entry.opponentName : 'Gimonäs Umeå IF'),
    opponentName: entry.opponentName,
    homeScore: null,
    awayScore: null,
    matchStatus: 'upcoming', // Will be set properly by setMatchStatus
    duration: null,
    attendance: null,
    referee: null
  };
}

// Enhanced Profixio detail page parser to extract team type, venue, and series
async function enrichProfixioMatchWithDetails(match) {
  if (!match.detailUrl) return match;
  
  try {
    const html = await fetchUrl(match.detailUrl);
    
    // Extract team type from league/series info
    const leagueMatch = html.match(/<h2[^>]*class="[^"]*text-xl[^"]*"[^>]*>([^<]+)<\/h2>/i);
    if (leagueMatch) {
      const leagueText = leagueMatch[1].trim();
      match.series = leagueText;
      
      // Infer team type from series name
      if (/F\d{2}|F-?\d{2}|Flickor.*\d{2}/i.test(leagueText)) {
        const yearMatch = leagueText.match(/\d{2}/);
        if (yearMatch) match.teamType = `F-${yearMatch[0]}`;
      } else if (/P\d{2}|P-?\d{2}|Pojkar.*\d{2}/i.test(leagueText)) {
        const yearMatch = leagueText.match(/\d{2}/);
        if (yearMatch) match.teamType = `P-${yearMatch[0]}`;
      } else if (/Dam|Senior.*Dam/i.test(leagueText)) {
        match.teamType = 'Damer';
      } else if (/Herr|Senior.*Herr/i.test(leagueText)) {
        match.teamType = 'A-lag Herrar';
      }
    }
    
    // Extract venue - try multiple patterns
    let venueMatch = html.match(/<dt[^>]*>(?:Arena|Plats|Hall|Lokal)<\/dt>\s*<dd[^>]*>([^<]+)<\/dd>/i);
    if (!venueMatch) venueMatch = html.match(/<span[^>]*>(?:Arena|Plats|Hall):<\/span>\s*<span[^>]*>([^<]+)<\/span>/i);
    if (!venueMatch) venueMatch = html.match(/class="[^"]*venue[^"]*"[^>]*>([^<]+)</i);
    if (!venueMatch) venueMatch = html.match(/<svg[^>]*location[^>]*<\/svg>\s*<span[^>]*>([^<]+)<\/span>/i);
    
    if (venueMatch) {
      match.venue = venueMatch[1].trim();
    } else if (match.isHome) {
      match.venue = 'Öbacka SC'; // Default home venue
    }
    
    // Extract handbollplay URL
    const playUrlMatch = html.match(/href="(https:\/\/handbollplay\.se\/[^"]+)"/i);
    if (playUrlMatch) {
      const cleanUrl = playUrlMatch[1].split('?')[0];
      match.playUrl = cleanUrl;
    }
    
    // Extract team names from match header
    const teamMatch = html.match(/<h1[^>]*class="[^"]*text-2xl[^"]*"[^>]*>([^<]+)<\/h1>/i);
    if (teamMatch) {
      const matchTitle = teamMatch[1].trim();
      const teams = matchTitle.split(/\s*-\s*/);
      if (teams.length === 2) {
        const homeTeam = teams[0].trim();
        const awayTeam = teams[1].trim();
        
        // Determine if we're home or away
        if (homeTeam.toLowerCase().includes('härnösand') || homeTeam.toLowerCase().includes('harnosand')) {
          match.opponent = `${awayTeam} (hemma)`;
        } else {
          match.opponent = `${homeTeam} (borta)`;
        }
      }
    }
    
  } catch (error) {
    console.error(`[matcher] Failed to enrich match ${match.matchId}:`, error.message);
  }
  
  return match;
}

async function fetchAllProfixioMatches(dateFrom, dateTo) {
  const startDate = normalizeDate(parseDateString(dateFrom));
  const endDate = normalizeDate(parseDateString(dateTo));
  if (!startDate || !endDate || startDate > endDate) {
    console.warn(`[matcher] Invalid date range for Profixio fetch: ${dateFrom} -> ${dateTo}`);
    return [];
  }

  const seenMatchIds = new Set();
  const collected = [];
  const CHUNK_DAYS = 14;

  const collectRange = async (rangeStart, rangeEnd, depth = 0) => {
    if (!rangeStart || !rangeEnd || rangeStart > rangeEnd) return [];
    const fromStr = formatDateFromDate(rangeStart);
    const toStr = formatDateFromDate(rangeEnd);
    if (!fromStr || !toStr) return [];

    const url = buildProfixioUrl(fromStr, toStr);
    let html;
    try {
      html = await fetchUrl(url);
    } catch (error) {
      console.error(`[matcher] Error fetching Profixio matches (${fromStr} -> ${toStr}):`, error.message);
      return [];
    }
    const entries = parseProfixioMatches(html);

    if (
      entries.length >= PROFIXIO_MAX_PAGE_SIZE - 1 &&
      depth < PROFIXIO_MAX_RECURSION_DEPTH
    ) {
      const rangeDays = Math.floor((rangeEnd - rangeStart) / DAY_MS);
      if (rangeDays > 0) {
        const midOffset = Math.max(1, Math.floor(rangeDays / 2));
        const midDay = normalizeDate(addDays(rangeStart, midOffset));
        const leftEnd = normalizeDate(addDays(midDay, -1));
        const left = await collectRange(rangeStart, leftEnd, depth + 1);
        const right = await collectRange(midDay, rangeEnd, depth + 1);
        return [...left, ...right];
      }
    }

    return entries;
  };

  let cursor = new Date(startDate);
  while (cursor <= endDate) {
    const chunkEndCandidate = normalizeDate(addDays(cursor, CHUNK_DAYS - 1));
    const chunkEnd = chunkEndCandidate > endDate ? new Date(endDate) : chunkEndCandidate;
    const chunkEntries = await collectRange(cursor, chunkEnd);
    for (const entry of chunkEntries) {
      if (!entry || !Number.isFinite(entry.matchId)) continue;
      if (seenMatchIds.has(entry.matchId)) continue;
      seenMatchIds.add(entry.matchId);
      collected.push(entry);
    }
    cursor = normalizeDate(addDays(chunkEnd, 1));
  }

  collected.sort((a, b) => {
    const tsA = parseEventTimestamp(a.date, a.time) || 0;
    const tsB = parseEventTimestamp(b.date, b.time) || 0;
    return tsA - tsB;
  });

  console.log(`[matcher] Aggregated ${collected.length} Profixio matches across ${Math.ceil((endDate - startDate) / DAY_MS)} days`);
  return collected;
}

async function collectProfixioMatches() {
  const now = Date.now();
  // Look back 2 weeks and forward 12 months for comprehensive coverage
  const lookbackDate = shiftDate(new Date(now), -LOOKBACK_MS);
  const futureDate = shiftDate(new Date(now), MAX_MONTH_LOOKAHEAD * 30 * 24 * 60 * 60 * 1000);
  
  console.log(`[matcher] fetching profixio matches from ${lookbackDate} to ${futureDate}`);
  
  const entries = await fetchProfixioMatchesRange(lookbackDate, futureDate);
  
  if (entries.length === 0) {
    console.log('[matcher] no profixio entries found - using cached data');
    return [];
  }

  console.log(`[matcher] fetched ${entries.length} profixio entries, enriching with detail pages...`);

  // Enrich matches in small batches with delays to avoid overwhelming
  const matches = [];
  const batchSize = 5; // Process 5 at a time
  const delayBetweenBatches = 200; // 200ms delay between batches

  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize);
    const enrichedBatch = await Promise.all(
      batch.map(entry => enrichProfixioMatch(entry))
    );
    matches.push(...enrichedBatch);
    
    // Log progress
    if ((i + batchSize) % 20 === 0 || i + batchSize >= entries.length) {
      console.log(`[matcher] enriched ${Math.min(i + batchSize, entries.length)}/${entries.length} matches`);
    }
    
    // Add delay between batches to avoid rate limiting
    if (i + batchSize < entries.length) {
      await new Promise(resolve => setTimeout(resolve, delayBetweenBatches));
    }
  }

  console.log(`[matcher] finished enriching ${matches.length} matches`);
  return matches;
}

async function hydrateProfixioLiveData(matches) {
  if (!Array.isArray(matches) || matches.length === 0) return;
  const now = Date.now();
  let processed = 0;
  let scoresApplied = 0;
  let playUrlsApplied = 0;
  let feedsApplied = 0;
  let statsApplied = 0;
  let timelinesApplied = 0;
  let lineupApplied = 0;

  for (const match of matches) {
    if (!match || !match.matchId) continue;

    const matchTimestamp = parseEventTimestamp(match.date, match.time);
    const hasValidTimestamp = Number.isFinite(matchTimestamp);
    const matchHasStarted = hasValidTimestamp && now >= matchTimestamp;
    const withinLookahead = hasValidTimestamp && matchTimestamp <= now + PROFIXIO_RESULT_LOOKAHEAD_MS;

    if (!matchHasStarted && !withinLookahead) continue;

    const result = await fetchProfixioScore(match.matchId, match.detailUrl, match);
    if (!result) continue;

    processed += 1;

    if (result.playUrl) {
      try {
        const urlObj = new URL(result.playUrl);
        if (urlObj.hostname && urlObj.hostname.toLowerCase().endsWith('handbollplay.se')) {
          const cleanUrl = result.playUrl.split('?')[0];
          if (!match.playUrl || match.playUrl !== cleanUrl) {
            match.playUrl = cleanUrl;
            playUrlsApplied += 1;
          }
        }
      } catch (error) {
        // ignore invalid URLs
      }
    }

    if (result.matchEnded) {
      match.profixioMatchEnded = true;
    }

    if (result.score && matchHasStarted) {
      if (result.score === '0–0' && now - matchTimestamp > UNPUBLISHED_THRESHOLD_MS) {
        if (match.result !== 'Inte publicerat') {
          match.result = 'Inte publicerat';
          scoresApplied += 1;
        }
      } else if (match.result !== result.score) {
        match.result = result.score;
        scoresApplied += 1;
      }
    }

    if (Array.isArray(result.matchFeed) && result.matchFeed.length > 0) {
      const enrichedFeed = result.matchFeed.map((event) => {
        const enriched = { ...event };
        if (!enriched.team && match.isHome !== undefined) {
          const clubName = match.isHome ? match.homeTeam : match.awayTeam;
          if (clubName) {
            enriched.team = clubName;
          }
        }
        return enriched;
      });
      match.matchFeed = enrichedFeed;
      feedsApplied += 1;
    }

    let matchStatsUpdated = false;
    let timelineUpdated = false;

    if (Array.isArray(result.scoreTimeline) && result.scoreTimeline.length > 0) {
      match.scoreTimeline = result.scoreTimeline.map((entry) => ({
        ...entry,
        homeTeam: match.homeTeam || entry.homeTeam || undefined,
        awayTeam: match.awayTeam || entry.awayTeam || undefined,
      }));
      timelineUpdated = true;
    }

    if (result.eventSummary) {
      match.eventSummary = result.eventSummary;
      matchStatsUpdated = true;
    }

    if (result.playerStats) {
      match.playerStats = result.playerStats;
      matchStatsUpdated = true;
    }

    if (Array.isArray(result.teamStats) && result.teamStats.length > 0) {
      match.teamStats = result.teamStats;
      matchStatsUpdated = true;
    }

    if (result.lineup) {
      match.lineup = result.lineup;
      lineupApplied += 1;
    }

    if (result.lastEventAt) {
      match.lastEventAt = result.lastEventAt;
    }

    if (result.profixioSnapshotAt) {
      match.profixioSnapshotAt = result.profixioSnapshotAt;
    }

    if (matchStatsUpdated) {
      statsApplied += 1;
    }

    if (timelineUpdated) {
      timelinesApplied += 1;
    }
  }

  if (processed > 0) {
    console.log(
      `[matcher] Hydrated ${processed} matches with Profixio live data (scores: ${scoresApplied}, playUrls: ${playUrlsApplied}, feeds: ${feedsApplied}, stats: ${statsApplied}, timelines: ${timelinesApplied}, lineups: ${lineupApplied})`,
    );
  }
}

async function runUpdate() {
  // NEW: Use ONLY Profixio as data source (removed laget.se dependency)
  console.log('[matcher] ===== Starting update (Profixio-only mode) =====');
  
  let matches = await collectProfixioMatches();
  
  console.log(`[matcher] Collected ${matches.length} matches from Profixio`);
  
  // CRITICAL FIX: If no matches collected (network error, etc.), use cached data
  if (!matches || matches.length === 0) {
    console.warn('[matcher] No Profixio matches collected - using cached data');
    const cached = await loadCacheFromDisk();
    if (cached && (cached.current || cached.old)) {
      console.log(`[matcher] Using cached data: ${(cached.current || []).length} current, ${(cached.old || []).length} old`);
      return { current: cached.current || [], old: cached.old || [] };
    }
    console.error('[matcher] No cached data available - returning empty arrays');
    return { current: [], old: [] };
  }
  
  matches.sort((a, b) => {
    if (a.timestamp === null && b.timestamp === null) return 0;
    if (a.timestamp === null) return 1;
    if (b.timestamp === null) return -1;
    return a.timestamp - b.timestamp;
  });

  await hydrateProfixioLiveData(matches);

  // NOTE: Matches already have all Profixio data (teamType, venue, series, playUrl, result, matchFeed)
  // No need to call applyProfixioResults() - that was for the old laget.se flow
  
  // Set default "0–0" for any started match that still has null result
  // (in case Profixio is down or doesn't have the match)
  markStartedMatches(matches);
  
  // Mark matches that finished long ago but still show 0-0 as "Inte publicerat"
  markUnpublishedResults(matches);
  
  // Set match status (upcoming, live, finished) based on time and result
  setMatchStatus(matches);

  const now = Date.now();

  // Load existing old matches from disk (to keep historical data)
  const [existingOldMatches, existingCurrentMatches] = await Promise.all([
    loadExistingOldMatches(),
    loadExistingCurrentMatches(),
  ]);
  const previousCurrentMap = new Map();
  for (const match of existingCurrentMatches) {
    const key = `${match.date}|${match.time}|${match.opponent}`;
    if (!previousCurrentMap.has(key)) {
      previousCurrentMap.set(key, match);
    }
  }
 
  // Create a map of existing old matches by unique key (date + time + opponent)
  const existingOldMap = new Map();
  for (const match of existingOldMatches) {
    const key = `${match.date}|${match.time}|${match.opponent}`;
    const matchTime = parseEventTimestamp(match.date, match.time);
    // Guard against future matches somehow ending up in the old cache
    if (Number.isFinite(matchTime) && matchTime > now + 15 * 60 * 1000) {
      continue;
    }
    existingOldMap.set(key, match);
  }
  
  // NEW: Try to enrich existing old matches with Profixio data (especially to replace laget.se URLs)
  console.log('[matcher] Enriching existing old matches with current Profixio data...');
  for (const oldMatch of existingOldMatches) {
    // Try to find matching Profixio match to update ALL fields (not just missing ones)
    const opponentInfo = parseOpponentField(oldMatch.opponent);
    if (!opponentInfo.name || opponentInfo.isHome === null) continue;
    
    const normalizedOpponent = normalizeName(opponentInfo.name);
    const profixioMatch = matches.find(m => {
      const mOppInfo = parseOpponentField(m.opponent);
      if (!mOppInfo.name) return false;
      
      const mNormOpp = normalizeName(mOppInfo.name);
      return m.date === oldMatch.date &&
             mOppInfo.isHome === opponentInfo.isHome &&
             (mNormOpp === normalizedOpponent || 
              mNormOpp.includes(normalizedOpponent) || 
              normalizedOpponent.includes(mNormOpp));
    });
    
    if (profixioMatch) {
      const inferredTeamType = inferTeamTypeFromSeries(
        profixioMatch.series,
        profixioMatch.homeTeam,
        profixioMatch.awayTeam,
        profixioMatch.isHome
      );
      const enrichedTeamType =
        (profixioMatch.teamType && profixioMatch.teamType !== DEFAULT_TEAM_TYPE)
          ? profixioMatch.teamType
          : inferredTeamType;

      if (enrichedTeamType && enrichedTeamType !== DEFAULT_TEAM_TYPE) {
        if (!oldMatch.teamType || oldMatch.teamType === DEFAULT_TEAM_TYPE || oldMatch.teamType !== enrichedTeamType) {
          oldMatch.teamType = enrichedTeamType;
        }
      }

      oldMatch.venue = profixioMatch.venue || oldMatch.venue;
      oldMatch.series = profixioMatch.series || oldMatch.series;
      oldMatch.infoUrl = profixioMatch.infoUrl; // ALWAYS use Profixio URL
      console.log(`[matcher] Enriched old match: ${oldMatch.date} ${oldMatch.opponent} with ${enrichedTeamType || 'no update'}`);
    }
  }

  // Split into current and old based on match status and time
  let current = [];
  const newOldMatches = [];

  for (const m of matches) {
    const ts = Number.isFinite(m.timestamp) ? m.timestamp : parseEventTimestamp(m.date, m.time);
    const out = { ...m };
    
    // Ensure playUrl field exists (initialize if missing)
    if (!('playUrl' in out)) {
      out.playUrl = null;
    }
    
    // DON'T reset matchFeed to null - preserve it if it exists!
    // Only initialize if it truly doesn't exist (but preserve existing data)
    // The matchFeed is precious data that was fetched from Profixio API
    
    // Ensure playUrl is only handbollplay for current matches
    if (out.playUrl) {
      try {
        const u = new URL(out.playUrl);
        if (!u.hostname || !u.hostname.toLowerCase().endsWith('handbollplay.se')) {
          out.playUrl = null;
        } else {
          out.playUrl = out.playUrl.split('?')[0];
        }
      } catch (e) {
        out.playUrl = null;
      }
    }

    // Preserve previously known teamType if inference failed this run
    if (!out.teamType || out.teamType === DEFAULT_TEAM_TYPE) {
      const key = `${out.date}|${out.time}|${out.opponent}`;
      const previous = previousCurrentMap.get(key) || existingOldMap.get(key);
      if (previous && previous.teamType && previous.teamType !== DEFAULT_TEAM_TYPE) {
        out.teamType = previous.teamType;
      }
    }

    // Remove timestamp before storing
    delete out.timestamp;
    
    const ended = hasMatchEnded(out, ts, now);
    const stayCurrent = shouldStayInCurrent(out, ts, now);
    computeTimeFields(out, ts, now);

    if (ended && !stayCurrent) {
      if (!out.matchFeed || (Array.isArray(out.matchFeed) && out.matchFeed.length === 0)) {
        out.playUrl = null;
      }
      const key = `${out.date}|${out.time}|${out.opponent}`;
      const minutesSince = Number.isFinite(ts) ? Math.floor((now - ts) / (60 * 1000)) : null;
      console.log(
        `[matcher] Moving to old: ${out.date} ${out.time} ${out.opponent} [${out.matchStatus || 'unknown'}]` +
          (minutesSince !== null ? ` (${minutesSince}min ago)` : ''),
      );
      newOldMatches.push({ key, match: out });
    } else {
      current.push(out);
    }
  }

  // Merge new old matches with existing old matches (avoiding duplicates)
  for (const { key, match } of newOldMatches) {
    const existing = existingOldMap.get(key);
    if (!existing) {
      // New match, just add it
      existingOldMap.set(key, match);
    } else {
      // Merge intelligently: prefer data with more information
      const merged = {
        ...existing,
        ...match,
        // Keep the richest matchFeed (most events)
        matchFeed: (() => {
          const newFeed = match.matchFeed;
          const oldFeed = existing.matchFeed;
          if (!newFeed || !Array.isArray(newFeed) || newFeed.length === 0) return oldFeed;
          if (!oldFeed || !Array.isArray(oldFeed) || oldFeed.length === 0) return newFeed;
          // Keep whichever has more events
          return newFeed.length >= oldFeed.length ? newFeed : oldFeed;
        })(),
        // Keep playUrl if available
        playUrl: match.playUrl || existing.playUrl || null,
        // Prefer actual score over "Inte publicerat" or "0-0"
        result: (() => {
          const newRes = match.result;
          const oldRes = existing.result;
          // If either has a real score (not null, not 0-0, not "Inte publicerat"), use it
          if (newRes && newRes !== '0–0' && newRes !== 'Inte publicerat' && newRes.includes('–')) return newRes;
          if (oldRes && oldRes !== '0–0' && oldRes !== 'Inte publicerat' && oldRes.includes('–')) return oldRes;
          return newRes || oldRes;
        })(),
        // Preserve outcome calculations
        homeScore: match.homeScore !== null && match.homeScore !== undefined ? match.homeScore : existing.homeScore,
        awayScore: match.awayScore !== null && match.awayScore !== undefined ? match.awayScore : existing.awayScore,
        goalDifference: match.goalDifference !== null && match.goalDifference !== undefined ? match.goalDifference : existing.goalDifference,
        outcome: match.outcome || existing.outcome
      };
      existingOldMap.set(key, merged);
    }
  }

  // Remove any duplicates from current (shouldn't happen, but be safe)
  const currentMap = new Map();
  for (const match of current) {
    const key = `${match.date}|${match.time}|${match.opponent}`;
    if (!currentMap.has(key)) {
      currentMap.set(key, match);
    } else {
      // Duplicate found - keep the one with more data
      const existing = currentMap.get(key);
      const hasFeed = match.matchFeed && Array.isArray(match.matchFeed) && match.matchFeed.length > 0;
      const existingHasFeed = existing.matchFeed && Array.isArray(existing.matchFeed) && existing.matchFeed.length > 0;
      if (hasFeed && !existingHasFeed) {
        currentMap.set(key, match);
      }
    }
  }
  current = Array.from(currentMap.values());
  
  // Ensure matches that remain current are not duplicated in the old cache
  for (const match of current) {
    const key = `${match.date}|${match.time}|${match.opponent}`;
    existingOldMap.delete(key);
  }
  
  // Sort current matches by date/time (oldest first, so upcoming matches are in chronological order)
  current.sort((a, b) => {
    const tsA = parseEventTimestamp(a.date, a.time) || 0;
    const tsB = parseEventTimestamp(b.date, b.time) || 0;
    return tsA - tsB; // Oldest first (chronological)
  });

  // Convert map back to array
  let allOldMatches = Array.from(existingOldMap.values());
  
  // Set match status for old matches (all should be 'finished')
  setMatchStatus(allOldMatches);
  
  // CRITICAL FIX: Remove any upcoming or live matches from old matches
  // This handles cases where matches were incorrectly added to oldmatches.json
  allOldMatches = allOldMatches.filter(match => {
    const ts = parseEventTimestamp(match.date, match.time);
    if (!ts) return true; // Keep if we can't parse timestamp
    
    const timeSinceStart = now - ts;
    const matchHasStarted = timeSinceStart > 0;
    
    // Only keep in old matches if:
    // 1. Match has started (not in the future)
    // 2. AND (match is finished OR it started more than 4 hours ago)
    const shouldStayInOld = matchHasStarted && 
      (match.matchStatus === 'finished' || timeSinceStart > (MATCH_DURATION_MS + OLD_THRESHOLD_MS));
    
    if (!shouldStayInOld) {
      console.log(`[matcher] Removing from old: ${match.date} ${match.time} ${match.opponent} [${match.matchStatus}] (${Math.floor(-timeSinceStart / (60 * 1000))}min until start)`);
    }
    
    return shouldStayInOld;
  });
  
  // Clean up: Keep only last 30 days of old matches to prevent file from growing indefinitely
  const KEEP_OLD_MATCHES_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  allOldMatches = allOldMatches.filter((m) => {
    const matchTime = parseEventTimestamp(m.date, m.time);
    const hasFeed = m.matchFeed && Array.isArray(m.matchFeed) && m.matchFeed.length > 0;

    if (Number.isFinite(matchTime)) {
      if (matchTime > now) {
        return false;
      }
      const age = now - matchTime;
      return age < KEEP_OLD_MATCHES_MS || hasFeed;
    }

    // Matches without a valid timestamp are only kept if they have rich data
    return hasFeed;
  });
  
  // Sort by date (newest first) for easy browsing
  allOldMatches.sort((a, b) => {
    const tsA = parseEventTimestamp(a.date, a.time) || 0;
    const tsB = parseEventTimestamp(b.date, b.time) || 0;
    return tsB - tsA; // Newest first
  });

  // CRITICAL FIX: Don't write empty arrays if we have cached data
  if (current.length === 0 && allOldMatches.length === 0) {
    console.warn('[matcher] Both arrays empty - skipping disk write to preserve cached data');
    const cached = await loadCacheFromDisk();
    return { current: cached?.current || [], old: cached?.old || [] };
  }

  const combinedMatches = [...current, ...allOldMatches];
  combinedMatches.sort((a, b) => {
    const tsA = parseEventTimestamp(a.date, a.time) || 0;
    const tsB = parseEventTimestamp(b.date, b.time) || 0;
    return tsB - tsA;
  });

  latestMatches = combinedMatches;
  latestCurrentMatches = current;
  latestOldMatches = allOldMatches;

  await ensureCacheDir();
  await fs.writeFile(MATCHES_FILE, JSON.stringify(combinedMatches, null, 2), 'utf8');

  const timestamp = new Date().toLocaleTimeString('sv-SE', { hour12: false });
  
  // Enhanced logging with breakdown
  const stats = {
    current: {
      total: current.length,
      upcoming: current.filter(m => m.matchStatus === 'upcoming').length,
      live: current.filter(m => m.matchStatus === 'live').length,
      finished: current.filter(m => m.matchStatus === 'finished').length
    },
    old: {
      total: allOldMatches.length,
      withFeed: allOldMatches.filter(m => m.matchFeed && m.matchFeed.length > 0).length,
      newMoved: newOldMatches.length
    }
  };
  
  console.log(`[matcher] updated at ${timestamp}`);
  console.log(`[matcher] current: ${stats.current.total} (upcoming: ${stats.current.upcoming}, live: ${stats.current.live}, finished: ${stats.current.finished})`);
  console.log(`[matcher] old: ${stats.old.total} (with feed: ${stats.old.withFeed}, newly moved: ${stats.old.newMoved})`);
  
  return { current, old: allOldMatches };
}

function fetchAndCacheMatches() {
  if (currentUpdate) return currentUpdate;
  currentUpdate = (async () => {
    try {
      return await runUpdate();
    } catch (error) {
      console.error('[matcher] update failed', error);
      throw error;
    } finally {
      currentUpdate = null;
    }
  })();
  return currentUpdate;
}

function startBackgroundUpdater() {
  if (intervalHandle) return;

  // Load cached data first so we have something to show immediately
  (async () => {
    try {
      await ensureCacheDir();
      const cached = await loadCacheFromDisk();
      if (cached) {
        latestCurrentMatches = cached.current || [];
        latestOldMatches = cached.old || [];
        console.log(`[matcher] Loaded from disk: ${latestCurrentMatches.length} current, ${latestOldMatches.length} old`);
      }
      // Then do first update
      await fetchAndCacheMatches();
    } catch (error) {
      console.error('[matcher] startup failed', error);
    }
  })();

  intervalHandle = setInterval(() => {
    fetchAndCacheMatches().catch(() => {});
  }, UPDATE_INTERVAL_MS);
}

router.get('/data/current', async (_req, res) => {
  // CRITICAL FIX: If no data in memory, try loading from disk
  if (!latestCurrentMatches || latestCurrentMatches.length === 0) {
    console.log('[matcher] No current matches in memory, loading from disk...');
    const cached = await loadCacheFromDisk();
    if (cached?.current) {
      latestCurrentMatches = cached.current;
      console.log(`[matcher] Loaded ${latestCurrentMatches.length} matches from disk`);
    }
  }

  if (!latestCurrentMatches) {
    res.status(503).json({ error: 'no data yet' });
    return;
  }

  res.json(latestCurrentMatches);
});

// Get only old (already played) matches
router.get('/data/old', async (_req, res) => {
  // Load from disk if no data in memory
  if (!latestOldMatches || latestOldMatches.length === 0) {
    console.log('[matcher] No old matches in memory, loading from disk...');
    const cached = await loadCacheFromDisk();
    if (cached?.old) {
      latestOldMatches = cached.old;
      console.log(`[matcher] Loaded ${latestOldMatches.length} old matches from disk`);
    }
  }

  // Return 503 if still no data available
  if (!latestOldMatches || latestOldMatches.length === 0) {
    res.status(503).json({ 
      error: 'no_data_yet',
      message: 'No old matches available yet. Data is still being fetched.'
    });
    return;
  }

  // Return old matches with metadata
  res.json({
    matches: latestOldMatches,
    count: latestOldMatches.length,
    lastUpdated: new Date().toISOString(),
    stats: {
      total: latestOldMatches.length,
      wins: latestOldMatches.filter(m => m.outcome === 'win').length,
      losses: latestOldMatches.filter(m => m.outcome === 'loss').length,
      draws: latestOldMatches.filter(m => m.outcome === 'draw').length,
      withResults: latestOldMatches.filter(m => m.result && m.result !== 'Inte publicerat').length
    }
  });
});

router.get('/data', async (_req, res) => {
  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    await loadCacheFromDisk();
  }

  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    res.status(503).json({ error: 'no data yet' });
    return;
  }

  res.json({ current: latestCurrentMatches, old: latestOldMatches });
});

// Enhanced endpoint with statistics and metadata for frontend
router.get('/data/enhanced', async (_req, res) => {
  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    await loadCacheFromDisk();
  }

  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    res.status(503).json({ error: 'no data yet' });
    return;
  }

  const current = latestCurrentMatches;
  const old = latestOldMatches;

  // Calculate statistics for frontend
  const stats = {
    current: {
      total: current.length,
      upcoming: current.filter(m => m.matchStatus === 'upcoming').length,
      live: current.filter(m => m.matchStatus === 'live').length,
      finished: current.filter(m => m.matchStatus === 'finished').length,
      withPlayUrl: current.filter(m => m.playUrl).length,
      byTeamType: {}
    },
    old: {
      total: old.length,
      withFeed: old.filter(m => m.matchFeed && m.matchFeed.length > 0).length,
      withPlayUrl: old.filter(m => m.playUrl).length,
      wins: old.filter(m => m.outcome === 'win').length,
      losses: old.filter(m => m.outcome === 'loss').length,
      draws: old.filter(m => m.outcome === 'draw').length,
      byTeamType: {}
    },
    lastUpdate: new Date().toISOString()
  };

  // Group by team type
  for (const match of current) {
    const tt = match.teamType || 'Unknown';
    stats.current.byTeamType[tt] = (stats.current.byTeamType[tt] || 0) + 1;
  }
  
  for (const match of old) {
    const tt = match.teamType || 'Unknown';
    stats.old.byTeamType[tt] = (stats.old.byTeamType[tt] || 0) + 1;
  }

  // Group current matches by status for easy frontend rendering
  const grouped = {
    live: current.filter(m => m.matchStatus === 'live'),
    upcoming: current.filter(m => m.matchStatus === 'upcoming'),
    recentFinished: current.filter(m => m.matchStatus === 'finished') // Recently finished, still in current
  };

  res.json({
    current,
    old,
    grouped,
    stats,
    meta: {
      lastUpdate: new Date().toISOString(),
      updateInterval: '30 seconds',
      version: '2.0'
    }
  });
});

// Comprehensive stats endpoint - analyzes all matches and player events
router.get('/data/stats', async (req, res) => {
  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    await loadCacheFromDisk();
  }

  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    res.status(503).json({ error: 'no data yet' });
    return;
  }

  const current = latestCurrentMatches;
  const old = latestOldMatches;
  const allMatches = latestMatches.length > 0 ? latestMatches : [...current, ...old];
  
  // Team filter (optional query param)
  const teamFilter = req.query.team || req.query.teamType;
  let filteredMatches = allMatches;
  if (teamFilter) {
    filteredMatches = allMatches.filter(m => m.teamType === teamFilter);
  }

  // Initialize statistics
  const stats = {
    overview: {
      totalMatches: filteredMatches.length,
      currentMatches: current.filter(m => !teamFilter || m.teamType === teamFilter).length,
      oldMatches: old.filter(m => !teamFilter || m.teamType === teamFilter).length,
      matchesWithFeed: filteredMatches.filter(m => m.matchFeed && m.matchFeed.length > 0).length,
      liveMatches: current.filter(m => m.matchStatus === 'live' && (!teamFilter || m.teamType === teamFilter)).length,
      upcomingMatches: current.filter(m => m.matchStatus === 'upcoming' && (!teamFilter || m.teamType === teamFilter)).length
    },
    matchResults: {
      wins: filteredMatches.filter(m => m.outcome === 'win').length,
      losses: filteredMatches.filter(m => m.outcome === 'loss').length,
      draws: filteredMatches.filter(m => m.outcome === 'draw').length,
      totalGoalsScored: 0,
      totalGoalsConceded: 0,
      averageGoalsScored: 0,
      averageGoalsConceded: 0
    },
    playerStats: {
      topScorers: [],
      mostAssists: [],
      mostSuspensions: [],
      bestPenaltyTakers: []
    },
    eventStats: {
      goals: 0,
      penalties: 0,
      suspensions: 0,
      timeouts: 0,
      sevenMeterThrows: 0,
      sevenMeterMisses: 0,
      sevenMeterGoals: 0
    },
    byTeam: {},
    byPlayer: {},
    lastUpdate: new Date().toISOString()
  };

  // Process all matches with feeds
  for (const match of filteredMatches) {
    if (!match.matchFeed || !Array.isArray(match.matchFeed) || match.matchFeed.length === 0) {
      continue;
    }

    // Calculate goals scored/conceded
    if (match.homeScore !== null && match.homeScore !== undefined && 
        match.awayScore !== null && match.awayScore !== undefined) {
      if (match.isHome) {
        stats.matchResults.totalGoalsScored += match.homeScore;
        stats.matchResults.totalGoalsConceded += match.awayScore;
      } else {
        stats.matchResults.totalGoalsScored += match.awayScore;
        stats.matchResults.totalGoalsConceded += match.homeScore;
      }
    }

    // Process each event
    for (const event of match.matchFeed) {
      if (!event || !event.type) continue;

      const eventType = event.type;
      const player = event.player || null;
      const playerNumber = event.playerNumber || null;
      const playerId = event.playerId || null;
      const team = event.team || null;
      
      // Check if this is our team
      const isOurTeam = team && (
        team.toLowerCase().includes('härnösand') || 
        team.toLowerCase().includes('harnosand') ||
        team.toLowerCase().includes('gimonäs') ||
        team.toLowerCase().includes('gimonas')
      );

      // Initialize player stats
      const initPlayer = (playerName) => {
        if (!stats.byPlayer[playerName]) {
          stats.byPlayer[playerName] = {
            name: playerName,
            number: playerNumber,
            playerId: playerId,
            goals: 0,
            assists: 0,
            suspensions: 0,
            penaltyGoals: 0,
            penaltyMisses: 0,
            matches: new Set()
          };
        }
      };

      // Count events by type
      if (eventType === 'Mål' || event.eventTypeId === 192) {
        stats.eventStats.goals++;
        if (player && isOurTeam) {
          initPlayer(player);
          stats.byPlayer[player].goals++;
          stats.byPlayer[player].matches.add(`${match.date} ${match.time}`);
        }
      } else if (eventType === 'Mål 7-m' || event.eventTypeId === 194) {
        stats.eventStats.sevenMeterGoals++;
        if (player && isOurTeam) {
          initPlayer(player);
          stats.byPlayer[player].penaltyGoals++;
          stats.byPlayer[player].goals++;
          stats.byPlayer[player].matches.add(`${match.date} ${match.time}`);
        }
      } else if (eventType === '7-m miss' || event.eventTypeId === 195) {
        stats.eventStats.sevenMeterMisses++;
        if (player && isOurTeam) {
          initPlayer(player);
          stats.byPlayer[player].penaltyMisses++;
          stats.byPlayer[player].matches.add(`${match.date} ${match.time}`);
        }
      } else if (eventType === 'Tilldömd 7-m' || event.eventTypeId === 193) {
        stats.eventStats.sevenMeterThrows++;
      } else if (eventType === 'Utvisning' || event.eventTypeId === 196) {
        stats.eventStats.suspensions++;
        if (player && isOurTeam) {
          initPlayer(player);
          stats.byPlayer[player].suspensions++;
          stats.byPlayer[player].matches.add(`${match.date} ${match.time}`);
        }
      } else if (eventType === 'Timeout' || event.eventTypeId === 202) {
        stats.eventStats.timeouts++;
      }
      
      // Track assists
      if (event.assist && isOurTeam) {
        initPlayer(event.assist);
        stats.byPlayer[event.assist].assists++;
        stats.byPlayer[event.assist].matches.add(`${match.date} ${match.time}`);
      }
    }
  }

  // Calculate averages
  const matchesWithScores = filteredMatches.filter(m => 
    m.homeScore !== null && m.homeScore !== undefined && 
    m.awayScore !== null && m.awayScore !== undefined
  ).length;
  
  if (matchesWithScores > 0) {
    stats.matchResults.averageGoalsScored = (stats.matchResults.totalGoalsScored / matchesWithScores).toFixed(2);
    stats.matchResults.averageGoalsConceded = (stats.matchResults.totalGoalsConceded / matchesWithScores).toFixed(2);
  }

  // Convert to arrays and sort
  const playerArray = Object.values(stats.byPlayer).map(p => ({
    ...p,
    matchesPlayed: p.matches.size,
    matches: undefined
  }));

  stats.playerStats.topScorers = playerArray
    .filter(p => p.goals > 0)
    .sort((a, b) => b.goals - a.goals)
    .slice(0, 20)
    .map((p, idx) => ({ rank: idx + 1, ...p }));

  stats.playerStats.mostAssists = playerArray
    .filter(p => p.assists > 0)
    .sort((a, b) => b.assists - a.assists)
    .slice(0, 20)
    .map((p, idx) => ({ rank: idx + 1, ...p }));

  stats.playerStats.mostSuspensions = playerArray
    .filter(p => p.suspensions > 0)
    .sort((a, b) => b.suspensions - a.suspensions)
    .slice(0, 10)
    .map((p, idx) => ({ rank: idx + 1, ...p }));

  stats.playerStats.bestPenaltyTakers = playerArray
    .filter(p => p.penaltyGoals > 0 || p.penaltyMisses > 0)
    .map(p => ({
      ...p,
      penaltyPercentage: p.penaltyGoals + p.penaltyMisses > 0 
        ? ((p.penaltyGoals / (p.penaltyGoals + p.penaltyMisses)) * 100).toFixed(1)
        : 0
    }))
    .sort((a, b) => b.penaltyGoals - a.penaltyGoals)
    .slice(0, 10)
    .map((p, idx) => ({ rank: idx + 1, ...p }));

  // Group by team type
  const teamTypes = [...new Set(filteredMatches.map(m => m.teamType).filter(Boolean))];
  for (const teamType of teamTypes) {
    const teamMatches = filteredMatches.filter(m => m.teamType === teamType);
    stats.byTeam[teamType] = {
      totalMatches: teamMatches.length,
      wins: teamMatches.filter(m => m.outcome === 'win').length,
      losses: teamMatches.filter(m => m.outcome === 'loss').length,
      draws: teamMatches.filter(m => m.outcome === 'draw').length,
      withFeed: teamMatches.filter(m => m.matchFeed && m.matchFeed.length > 0).length,
      live: teamMatches.filter(m => m.matchStatus === 'live').length,
      upcoming: teamMatches.filter(m => m.matchStatus === 'upcoming').length
    };
  }

  res.json(stats);
});

router.get('/update', async (req, res) => {
  try {
    const result = await fetchAndCacheMatches();
    res.json({ ok: true, current: result.current.length, old: result.old.length });
  } catch (error) {
    res.status(500).json({ error: 'update_failed', message: error.message });
  }
});

// Get matches for a specific team
router.get('/data/team/:teamType', async (req, res) => {
  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    await loadCacheFromDisk();
  }

  if (latestCurrentMatches.length === 0 && latestOldMatches.length === 0) {
    res.status(503).json({ error: 'no data yet' });
    return;
  }

  const teamType = decodeURIComponent(req.params.teamType);
  const current = latestCurrentMatches.filter(m => m.teamType === teamType);
  const old = latestOldMatches.filter(m => m.teamType === teamType);

  res.json({
    teamType,
    current,
    old,
    stats: {
      upcoming: current.filter(m => m.matchStatus === 'upcoming').length,
      live: current.filter(m => m.matchStatus === 'live').length,
      played: old.length,
      wins: old.filter(m => m.outcome === 'win').length,
      losses: old.filter(m => m.outcome === 'loss').length,
      draws: old.filter(m => m.outcome === 'draw').length
    }
  });
});

startBackgroundUpdater();

module.exports = router;
