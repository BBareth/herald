// YouTube's WebSub push payload and its public RSS feed are the same Atom
// document, so both delivery paths share one parser. This is also why the
// project no longer depends on rss-parser.

export interface FeedEntry {
  channelId: string;
  videoId: string;
  title: string;
  link: string;
  author: string;
  published: string;
  updated: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  '&quot;': '"',
  '&#34;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&nbsp;': ' ',
};

const MAX_TITLE_LENGTH = 300;
const MAX_AUTHOR_LENGTH = 150;
const DEFAULT_MAX_ENTRIES = 50;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

export function isValidVideoId(videoId: string): boolean {
  return VIDEO_ID_RE.test(videoId);
}

export function sanitizeYouTubeLink(link: string, videoId: string): string {
  if (link) {
    try {
      const parsed = new URL(link);
      if (parsed.protocol === 'https:' && ALLOWED_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) {
        return parsed.toString();
      }
    } catch {
      /* fall through to canonical watch URL */
    }
  }
  return watchUrl(videoId);
}

export function decodeHtmlEntities(value: string): string {
  if (!value) {
    return value;
  }

  let decoded = value;

  // Feeds occasionally carry nested encodings such as `&amp;quot;`.
  for (let i = 0; i < 3; i++) {
    const next = decoded
      .replace(/&(quot|#34|apos|#39|amp|lt|gt|nbsp);/g, (entity) => NAMED_ENTITIES[entity] || entity)
      .replace(/&#(\d+);/g, (whole, codePoint) => safeFromCodePoint(Number(codePoint), whole))
      .replace(/&#x([0-9a-fA-F]+);/g, (whole, hexCodePoint) =>
        safeFromCodePoint(Number.parseInt(hexCodePoint, 16), whole)
      );

    if (next === decoded) {
      break;
    }

    decoded = next;
  }

  return decoded;
}

function extractTagValue(xml: string, tagName: string): string {
  const lowerXml = xml.toLowerCase();
  const openPrefix = `<${tagName.toLowerCase()}`;
  const closeTag = `</${tagName.toLowerCase()}>`;

  let pos = 0;
  while (pos < lowerXml.length) {
    const start = lowerXml.indexOf(openPrefix, pos);
    if (start === -1) {
      return '';
    }
    const afterName = lowerXml[start + openPrefix.length];
    if (afterName !== '>' && afterName !== ' ' && afterName !== '\t' && afterName !== '\r' && afterName !== '\n') {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = lowerXml.indexOf('>', start + openPrefix.length);
    if (openEnd === -1) {
      return '';
    }
    if (xml[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }
    const closeStart = lowerXml.indexOf(closeTag, openEnd + 1);
    if (closeStart === -1) {
      return '';
    }
    return decodeHtmlEntities(xml.slice(openEnd + 1, closeStart).trim());
  }
  return '';
}

function extractTagAttribute(tag: string, attrName: string): string {
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = tag.match(regex);
  return match ? decodeHtmlEntities(match[1] ?? match[2] ?? '') : '';
}

function findLinkHrefByRel(xml: string, desiredRel: string): string | null {
  const linkTags = xml.match(/<link\b[^>]*>/gi);
  if (!linkTags) {
    return null;
  }
  const target = desiredRel.toLowerCase();
  for (const tag of linkTags) {
    const rel = extractTagAttribute(tag, 'rel').toLowerCase();
    if (rel === target) {
      const href = extractTagAttribute(tag, 'href');
      if (href) {
        return href;
      }
    }
  }
  return null;
}

function extractLinkHref(xml: string): string {
  // Prefer rel="alternate" (the watch page); fall back to the first link.
  const alternate = findLinkHrefByRel(xml, 'alternate');
  if (alternate) {
    return alternate;
  }
  const firstTag = xml.match(/<link\b[^>]*>/i)?.[0];
  return firstTag ? extractTagAttribute(firstTag, 'href') : '';
}

// The <link rel="self"> href is the subscription topic URL. Its channel_id is
// the channel the notification was actually delivered for — reliable even for
// collaboration videos whose entry yt:channelId points at a collaborator.
export function extractTopicChannelId(xml: string): string {
  const selfLink = findLinkHrefByRel(xml, 'self') || '';
  return selfLink.match(/channel_id=([\w-]+)/i)?.[1] || '';
}

export function extractFeedTitle(xml: string): string {
  // The feed-level <title> sits before the first <entry>.
  const head = xml.split(/<entry[\s>]/i)[0];
  return extractTagValue(head, 'title').slice(0, MAX_TITLE_LENGTH);
}

function extractEntryBlocks(xml: string, maxEntries: number): string[] {
  const blocks: string[] = [];
  const lower = xml.toLowerCase();
  let pos = 0;

  while (blocks.length < maxEntries && pos < lower.length) {
    const start = lower.indexOf('<entry', pos);
    if (start === -1) {
      break;
    }
    const nextChar = lower[start + 6];
    if (nextChar !== '>' && nextChar !== ' ' && nextChar !== '\t' && nextChar !== '\r' && nextChar !== '\n') {
      pos = start + 6;
      continue;
    }
    const end = lower.indexOf('</entry>', start + 6);
    if (end === -1) {
      break;
    }
    blocks.push(xml.slice(start, end + 8));
    pos = end + 8;
  }

  return blocks;
}

export function parseFeedEntries(xml: string, maxEntries = DEFAULT_MAX_ENTRIES): FeedEntry[] {
  const head = xml.split(/<entry[\s>]/i)[0];
  const feedChannelId = extractTagValue(head, 'yt:channelId') || extractTopicChannelId(xml);
  const entries = extractEntryBlocks(xml, maxEntries);

  return entries
    .map((entryXml) => {
      const videoId =
        extractTagValue(entryXml, 'yt:videoId') || extractTagValue(entryXml, 'videoId');
      return {
        channelId:
          extractTagValue(entryXml, 'yt:channelId') ||
          extractTagValue(entryXml, 'channelId') ||
          feedChannelId,
        videoId,
        title: extractTagValue(entryXml, 'title').slice(0, MAX_TITLE_LENGTH),
        link: sanitizeYouTubeLink(extractLinkHref(entryXml), videoId),
        author: extractTagValue(entryXml, 'name').slice(0, MAX_AUTHOR_LENGTH),
        published: extractTagValue(entryXml, 'published').slice(0, 64),
        updated: extractTagValue(entryXml, 'updated').slice(0, 64),
      };
    })
    // Duplicate notifications (title/description edits that re-send an existing
    // video) are filtered downstream by the video_history claim, so entries are
    // never dropped on a published/updated delta here — that previously
    // discarded legitimate uploads (unlisted-then-public videos, scheduled
    // premieres, and large videos that finish processing long after publish).
    .filter((entry) => Boolean(entry.channelId && isValidVideoId(entry.videoId)));
}

export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}
