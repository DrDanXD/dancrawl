import robotsParser from 'robots-parser';
import { BOT_NAME, USER_AGENT } from './util.js';

const cache = new Map();

async function load(origin) {
  const robotsUrl = `${origin}/robots.txt`;
  try {
    const response = await fetch(robotsUrl, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(10000),
    });
    return robotsParser(robotsUrl, response.ok ? await response.text() : '');
  } catch {
    return robotsParser(robotsUrl, '');
  }
}

/** Parsed robots.txt for the site a URL belongs to (cached per origin). */
export function getRobots(url) {
  const { origin } = new URL(url);
  if (cache.size > 500) cache.clear();
  if (!cache.has(origin)) cache.set(origin, load(origin));
  return cache.get(origin);
}

export async function isAllowed(url) {
  return (await getRobots(url)).isAllowed(url, BOT_NAME) !== false;
}

/** Crawl-delay the site asks for, in milliseconds (0 when none). */
export async function crawlDelayMs(url) {
  return ((await getRobots(url)).getCrawlDelay(BOT_NAME) || 0) * 1000;
}
