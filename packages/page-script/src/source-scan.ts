// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Whole-source scans a navigation needs before the parse: the fonts it wants, its leading doctype
// and whether it has `on…=` attributes. The engine runs them and sends PageScript UTF-8 bytes, so
// the page isolate never holds the source as a string, which would live until a major GC.

import type { NavigateSource, SourceFontScan } from "@kitesurf/jsrpc-types/page-script";

// These BMP characters use emoji presentation by default. Most loaded fonts do not contain them.
// U+FE0F requests emoji presentation for other characters. Keep the escapes for classRanges.
export const EMOJI_BMP_SCAN =
  /[\u231A-\u231B\u23E9-\u23EC\u23F0\u23F3\u25FD-\u25FE\u2614-\u2615\u2648-\u2653\u267F\u2693\u26A1\u26AA-\u26AB\u26BD-\u26BE\u26C4-\u26C5\u26CE\u26D4\u26EA\u26F2-\u26F3\u26F5\u26FA\u26FD\u2705\u270A-\u270B\u2728\u274C\u274E\u2753-\u2755\u2757\u2795-\u2797\u27B0\u27BF\u2B1B-\u2B1C\u2B50\u2B55\uFE0F]/;

function matchesEither(pattern: RegExp, raw: string, decoded: string): boolean {
  return pattern.test(raw) || (decoded.length > 0 && pattern.test(decoded));
}

const EMOJI_SCAN = new RegExp(`${EMOJI_BMP_SCAN.source}|[\\u{1F000}-\\u{1FFFF}]`, "u");

function needsEmoji(raw: string, decoded: string): boolean {
  return matchesEither(EMOJI_SCAN, raw, decoded);
}

export const CJK_SCAN =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

// Han has regional glyph forms. SC is the default; Japanese and Traditional Chinese text gets its
// own face from a start tag's `lang` (core's rebuild_cjk_fallbacks), and kana alone selects JP.
// Prose, `data-lang` and `?lang=` do not count, `ja_JP` does, and `[^<>]*` stops at the next tag
// so the scan stays linear.
export const CJK_REGION_SCANS: readonly { region: string; lang: RegExp; range?: RegExp }[] = [
  {
    region: "JP",
    lang: /<[a-z][^<>]*\s(?:xml:)?lang\s*=\s*["']?ja(?![a-z0-9])/i,
    range: /[\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/,
  },
  {
    region: "TC",
    lang: /<[a-z][^<>]*\s(?:xml:)?lang\s*=\s*["']?zh[-_](?:TW|HK|MO|Hant)(?![a-z0-9])/i,
  },
];

// The `lang` match reads the markup; kana may be a numeric character reference, so the
// codepoint match reads the raw markup and decoded references without concatenating them.
function cjkRegionsIn(html: string, decoded: string): string[] {
  return CJK_REGION_SCANS.filter(
    ({ lang, range }) => lang.test(html) || (range ? matchesEither(range, html, decoded) : false),
  ).map(({ region }) => region);
}

function hasListMarkers(html: string): boolean {
  return /<(?:ul|ol|li)[\s/>]/i.test(html);
}

// U+2100-U+2BFF text wants the symbol-tier faces, which cover what the UA faces lack there.
export const SYMBOL_SCAN = /[\u2100-\u2BFF]/;

function needsSymbols(html: string, decoded: string): boolean {
  return matchesEither(SYMBOL_SCAN, html, decoded) || hasListMarkers(html);
}

/** Script faces in registration order, each with the characters that want it. */
export const SCRIPT_RANGES: readonly { tag: string; range: RegExp }[] = [
  // The Latin codepoints a profile's UA faces lack (Latin Extended-D/E, tone letters, 2E43-2E5D
  // punctuation, ff/st ligatures).
  {
    tag: "Latn",
    range:
      /[\u10FB\u1ABF-\u1AC0\u1AC5\u1AC7-\u1ACE\u1DF6-\u1DF9\u2E43-\u2E5D\uA700-\uA716\uA7AF\uA7B8-\uA7CA\uA7D0-\uA7D1\uA7D3\uA7D5-\uA7D9\uA7F2-\uA7F6\uAB66-\uAB6B\uFB00\uFB05-\uFB06]/,
  },
  { tag: "Arab", range: /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/ },
  { tag: "Hebr", range: /[\u0590-\u05FF\uFB1D-\uFB4F]/ },
  { tag: "Deva", range: /[\u0900-\u097F\uA8E0-\uA8FF]/ },
  { tag: "Thai", range: /[\u0E00-\u0E7F]/ },
  { tag: "Beng", range: /[\u0980-\u09FF]/ },
  { tag: "Taml", range: /[\u0B80-\u0BFF]/ },
  { tag: "Ethi", range: /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF]/ },
  { tag: "Guru", range: /[\u0A00-\u0A7F]/ },
  { tag: "Gujr", range: /[\u0A80-\u0AFF]/ },
  { tag: "Knda", range: /[\u0C80-\u0CFF]/ },
  { tag: "Mlym", range: /[\u0D00-\u0D7F]/ },
  { tag: "Telu", range: /[\u0C00-\u0C7F]/ },
  { tag: "Sinh", range: /[\u0D80-\u0DFF]/ },
  { tag: "Mymr", range: /[\u1000-\u109F\uAA60-\uAA7F\uA9E0-\uA9FF]/ },
  { tag: "Khmr", range: /[\u1780-\u17FF\u19E0-\u19FF]/ },
  { tag: "Laoo", range: /[\u0E80-\u0EFF]/ },
  { tag: "Geor", range: /[\u10A0-\u10FF\u2D00-\u2D2F\u1C90-\u1CBF]/ },
  { tag: "Armn", range: /[\u0530-\u058F\uFB13-\uFB17]/ },
  // Noto Sans KR cut to the Hangul blocks; the CJK face has no Hangul syllables.
  { tag: "Hang", range: /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uAC00-\uD7FF\uFFA0-\uFFDC]/ },
];

const ANY_SCRIPT_RANGE = new RegExp(
  "[" +
    SCRIPT_RANGES.map(({ tag, range }) => {
      const source = range.source;
      if (!source.startsWith("[") || !source.endsWith("]")) {
        throw new Error(
          `[kitesurf-fonts] SCRIPT_RANGES[${tag}] must be a bare char class, got ${source}`,
        );
      }
      return source.slice(1, -1);
    }).join("") +
    "]",
);

/** The characters named by numeric character references in `html`, without copying `html`. */
function decodedCharRefsOf(html: string): string {
  if (!html.includes("&#")) return "";
  let decoded = "";
  const refs = /&#(?:x([0-9a-f]+)|([0-9]+));?/gi;
  for (const match of html.matchAll(refs)) {
    const codePoint = Number.parseInt(match[1] ?? match[2] ?? "", match[1] ? 16 : 10);
    if (codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      decoded += String.fromCodePoint(codePoint);
    }
  }
  return decoded;
}

// Named references for ASCII, Latin-1 letters and everyday punctuation, which the UA faces
// draw. Any other name may stand for symbol text the scan cannot decode without the whole
// entity table, so PageScript probes the parsed text for it instead. `xcirc` is U+25EF.
const PLAIN_NAMED_REF =
  /^(?:amp|lt|gt|quot|apos|nbsp|shy|copy|reg|trade|deg|times|divide|middot|bull|hellip|[mn]dash|[lr][sd]quo|[sb]dquo|[lr]aquo|euro|pound|yen|cent|curren|sect|para|plusmn|micro|iexcl|iquest|ordf|ordm|sup[123]|frac(?:12|14|34)|(?:en|em|thin|hair)sp|zwn?j|lrm|rlm|(?!xcirc)[A-Za-z](?:acute|grave|circ|uml|tilde|ring|cedil|slash)|[AaOo]Elig|szlig|ETH|eth|THORN|thorn)$/;

function hasUncommonNamedRef(html: string): boolean {
  if (!html.includes("&")) return false;
  for (const match of html.matchAll(/&([A-Za-z][A-Za-z0-9]{1,31});/g)) {
    if (!PLAIN_NAMED_REF.test(match[1] ?? "")) return true;
  }
  return false;
}

// Codepoints Noto Sans Symbols 2 covers but Noto Sans Symbols does not. Fetching the second
// face only for these keeps its file off pages the first face already serves.
export const SYMBOLS2_EXCLUSIVE =
  /[\u21AF\u21E6-\u21F0\u21F3\u2218-\u2219\u2299\u22C4-\u22C6\u2316\u2318\u231A-\u231B\u2324-\u2328\u232B\u237B\u237D-\u237F\u23CE-\u23CF\u23E9-\u23EA\u23ED-\u23EF\u23F1-\u2426\u2440-\u244A\u25A0-\u25CB\u25CD-\u2609\u260E-\u2612\u2614-\u2623\u2630-\u2637\u263C\u2654-\u2668\u267F-\u268F\u269E-\u26A1\u26AA-\u26AC\u26BD-\u26CD\u26CF-\u26E1\u2700-\u2704\u2706-\u2709\u270B-\u271C\u2722-\u2727\u2729-\u274B\u274D\u274F-\u2753\u2756-\u2775\u2794\u2798-\u27AF\u27B1-\u27BE\u2800-\u28FF\u2981\u29BF\u29EB\u2B00-\u2B0D\u2B12-\u2B2F\u2B4D-\u2B73\u2B76-\u2B95\u2B97-\u2BFD\u2BFF]/;

function needsSymbols2(html: string, decoded: string): boolean {
  return matchesEither(SYMBOLS2_EXCLUSIVE, html, decoded) || hasListMarkers(html);
}

// Codepoints that Noto Sans Math maps and no face a page always has: the symbol faces, and the
// faces every UA profile registers before layout. Mono, serif, CJK and emoji load on demand, so
// their coverage keeps a codepoint here; core's math_exclusive test recomputes this set.
export const MATH_EXCLUSIVE =
  /[\u219A-\u21AE\u21B0-\u21E5\u21F1-\u21F2\u21F4-\u2211\u2213-\u2217\u221A-\u2298\u229A-\u22C3\u22C7-\u22FF\u2310\u2319\u2320-\u2321\u2336-\u237A\u2395\u239B-\u23AE\u23B0-\u23B9\u23DC-\u23E1\u2500\u2506\u250C\u2510\u2514\u2518\u2550\u2571-\u2572\u2577\u2580\u2584\u2588\u258C\u2590-\u2593\u27C0-\u27FF\u2900-\u2920\u2923-\u2980\u2982-\u29BE\u29C0-\u29EA\u29EC-\u2AFF\u2B0E-\u2B11\u2B30-\u2B4C\u2BFE]/;

function needsMath(html: string, decoded: string): boolean {
  return matchesEither(MATH_EXCLUSIVE, html, decoded);
}

const MONO_FACE = /(?:monospace|font-mono|DM(?:%20|\+|\s)+Mono)/i;

function needsMono(html: string): boolean {
  if (/<(pre|code|kbd|samp|tt|xmp|listing|plaintext)[\s/>]/i.test(html)) return true;
  return hasMonoStyleBlock(html) || hasMonoAttribute(html);
}

// Scanned with indexOf rather than a lazy regex: `<style` with no closing `>` or `</style>`
// made every candidate rescan the rest of the page, and this runs in the engine isolate
// before the navigate RPC.
function hasMonoStyleBlock(html: string): boolean {
  const opens = /<style/gi;
  let scannedTo = -1;
  for (let match = opens.exec(html); match !== null; match = opens.exec(html)) {
    const at = match.index;
    if (isAsciiWordChar(html.charCodeAt(at + "<style".length))) continue;
    if (at < scannedTo) continue;
    const open = html.indexOf(">", at);
    if (open < 0) break;
    const closes = /<\/style>/gi;
    closes.lastIndex = open + 1;
    const close = closes.exec(html);
    if (!close) break;
    scannedTo = close.index + "</style>".length;
    if (MONO_FACE.test(html.slice(open + 1, close.index))) return true;
  }
  return false;
}

function hasMonoAttribute(html: string): boolean {
  for (const [context] of html.matchAll(/(?:class|style)\s*=\s*(?:"[^"]*"|'[^']*')/gi)) {
    if (MONO_FACE.test(context)) return true;
  }
  return false;
}

function needsSerif(html: string): boolean {
  if (hasSerifOutsideSansSerif(html)) return true;
  return /\b(?:times(?:\s+new\s+roman)?|georgia|cambria|garamond|palatino|baskerville|didot|merriweather|noto\s+serif|pt\s+serif|source\s+serif|dm\s+serif|playfair|slabo|roboto\s+slab|constantia|sabon|book\s+antiqua)\b/i.test(
    html,
  );
}

const SANS_SERIF_LENGTH = "sans-serif".length;

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

// Same answer as testing /\bserif\b/i after html.replace(/sans-serif/gi, " "), without copying
// the page. Neither token can overlap another, so a `sans-serif` match only matters as the space
// it would leave beside a `serif`.
function hasSerifOutsideSansSerif(html: string): boolean {
  const tokens = /sans-serif|serif/gi;
  const sansSerifAt = /sans-serif/iy;
  let sansSerifEnd = -1;
  for (let match = tokens.exec(html); match !== null; match = tokens.exec(html)) {
    const start = match.index;
    const end = start + match[0].length;
    if (match[0].length === SANS_SERIF_LENGTH) {
      sansSerifEnd = end;
      continue;
    }
    const boundaryBefore =
      start === 0 || start === sansSerifEnd || !isAsciiWordChar(html.charCodeAt(start - 1));
    sansSerifAt.lastIndex = end;
    const boundaryAfter =
      end === html.length || !isAsciiWordChar(html.charCodeAt(end)) || sansSerifAt.test(html);
    if (boundaryBefore && boundaryAfter) return true;
  }
  return false;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

function isTagBoundary(code: number): boolean {
  return code === 0x3e || code === 0x2f || isAsciiSpace(code);
}

function matchesTagAt(html: string, pos: number, lowerTag: string): boolean {
  const end = pos + lowerTag.length;
  if (end > html.length || !isTagBoundary(html.charCodeAt(end))) return false;
  for (let i = 0; i < lowerTag.length; i++) {
    if ((html.charCodeAt(pos + i) | 0x20) !== lowerTag.charCodeAt(i)) return false;
  }
  return true;
}

const COMMENT_END = /--!?>/g;

function skipComment(html: string, start: number): number {
  if (html.charCodeAt(start + 4) === 0x3e) return start + 5;
  if (html.startsWith("->", start + 4)) return start + 6;
  COMMENT_END.lastIndex = start + 4;
  const end = COMMENT_END.exec(html);
  return end ? end.index + end[0].length : -1;
}

// HTML5 tag-close scanner (§13.2.5.32-38): finds the closing `>` and whether `/` is a real
// self-closing marker (not part of an unquoted attribute value like `<svg width=100%/>`).
function scanTagClose(html: string, openIdx: number): { close: number; selfClosing: boolean } {
  const len = html.length;
  // 0 = tag name, 1 = before attr value, 2 = unquoted attr value, 3 = self-closing `/`,
  // 4 = before attr name, 5 = attr name, 6 = after attr name.
  let state = 0;
  let quote = 0;
  for (let i = openIdx + 1; i < len; i++) {
    const ch = html.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) {
        quote = 0;
        state = 4;
      }
      continue;
    }
    if (ch === 0x3e) return { close: i, selfClosing: state === 3 };
    if (state === 0) {
      if (isAsciiSpace(ch)) state = 4;
      else if (ch === 0x2f && i > openIdx + 1) state = 3;
    } else if (state === 1) {
      if (isAsciiSpace(ch)) continue;
      if (ch === 0x22 || ch === 0x27) {
        quote = ch;
        state = 4;
      } else {
        state = 2;
      }
    } else if (state === 2) {
      if (isAsciiSpace(ch)) state = 4;
    } else if (state === 3 || state === 4) {
      if (isAsciiSpace(ch)) {
        state = 4;
        continue;
      }
      state = ch === 0x2f ? 3 : 5;
    } else if (state === 5) {
      if (ch === 0x3d) state = 1;
      else if (isAsciiSpace(ch)) state = 6;
      else if (ch === 0x2f) state = 3;
    } else {
      if (isAsciiSpace(ch)) continue;
      if (ch === 0x3d) state = 1;
      else state = ch === 0x2f ? 3 : 5;
    }
  }
  return { close: -1, selfClosing: false };
}

const RAW_TEXT_TAGS: readonly [string, RegExp][] = [
  ["script", /<\/script(?=[\t\n\f\r />])/gi],
  ["style", /<\/style(?=[\t\n\f\r />])/gi],
  ["textarea", /<\/textarea(?=[\t\n\f\r />])/gi],
  ["title", /<\/title(?=[\t\n\f\r />])/gi],
  ["xmp", /<\/xmp(?=[\t\n\f\r />])/gi],
];

// Advances past a comment, optional CDATA section, or markup tag at `lt`. Returns the offset
// after the token, `lt + 1` for plain `<`, or `-1` on an unterminated comment/CDATA/tag.
function advanceMarkupToken(
  html: string,
  lt: number,
  allowCdata: boolean,
): { next: number; selfClosing: boolean } {
  if (html.startsWith("<!--", lt)) {
    const end = skipComment(html, lt);
    return { next: end, selfClosing: false };
  }
  if (allowCdata && html.startsWith("<![CDATA[", lt)) {
    const end = html.indexOf("]]>", lt + 9);
    return { next: end < 0 ? -1 : end + 3, selfClosing: false };
  }
  const ch = html.charCodeAt(lt + 1);
  if (ch === 0x21 || ch === 0x3f) {
    const end = html.indexOf(">", lt + 2);
    return { next: end < 0 ? -1 : end + 1, selfClosing: false };
  }
  if (!isAsciiLetter(ch) && ch !== 0x2f) return { next: lt + 1, selfClosing: false };
  const tag = scanTagClose(html, lt);
  return { next: tag.close < 0 ? -1 : tag.close + 1, selfClosing: tag.selfClosing };
}

function skipRawTextTag(
  html: string,
  lt: number,
  afterOpen: number,
  tags: readonly [string, RegExp][],
): number {
  for (const [name, closeRe] of tags) {
    if (!matchesTagAt(html, lt + 1, name)) continue;
    closeRe.lastIndex = afterOpen;
    const end = closeRe.exec(html);
    if (!end) return -1;
    const endTag = scanTagClose(html, end.index);
    return endTag.close < 0 ? -1 : endTag.close + 1;
  }
  return afterOpen;
}

// True when a start tag matching `re` appears outside quoted attributes, comments, and raw-text
// bodies and satisfies `matchTag`. Unterminated tokens fail safe to `true`.
function hasRealTag(
  html: string,
  re: RegExp,
  matchTag: (html: string, open: number, close: number) => boolean,
): boolean {
  let cursor = 0;
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    const pos = match.index;
    if (pos < cursor) continue;
    while (cursor < pos) {
      const lt = html.indexOf("<", cursor);
      if (lt < 0 || lt >= pos) {
        cursor = pos;
        break;
      }
      const token = advanceMarkupToken(html, lt, false);
      if (token.next < 0) return true;
      cursor = token.next;
      if (!isAsciiLetter(html.charCodeAt(lt + 1))) continue;
      cursor = skipRawTextTag(html, lt, cursor, RAW_TEXT_TAGS);
      if (cursor < 0) return true;
    }
    if (cursor !== pos) continue;
    const tag = scanTagClose(html, pos);
    if (tag.close < 0) return true;
    if (matchTag(html, pos, tag.close)) return true;
    cursor = tag.close + 1;
  }
  return false;
}

function hasRealCanvasTag(html: string): boolean {
  return hasRealTag(html, /<canvas(?=[\t\n\f\r />])/gi, () => true);
}

function hasRealSrcdocIframe(html: string): boolean {
  return hasRealTag(html, /<iframe(?=[\t\n\f\r />])/gi, (src, open, close) =>
    /(?:^|[\t\n\f\r /])srcdoc[\t\n\f\r ]*=[\t\n\f\r ]*(?!""|'')/i.test(src.slice(open + 7, close)),
  );
}

// Walks only the bytes inside an `<svg>...</svg>` block to find its matching `</svg>`. Returns
// `html.length` for an unclosed `<svg>`, or `-1` to fail safe to full outlines on unterminated
// comments, CDATA, tags, or raw-text blocks inside `<foreignObject>`.
function scanSvgEnd(html: string, openClose: number): number {
  let depth = 1;
  let foreignDepth = 0;
  let i = openClose + 1;
  while (depth > 0) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return html.length;
    const next = html.charCodeAt(lt + 1);
    const token = advanceMarkupToken(html, lt, true);
    if (token.next < 0) return -1;
    i = token.next;
    if (next === 0x2f) {
      if (matchesTagAt(html, lt + 2, "svg")) depth--;
      else if (foreignDepth > 0 && matchesTagAt(html, lt + 2, "foreignobject")) foreignDepth--;
    } else if (isAsciiLetter(next)) {
      if (matchesTagAt(html, lt + 1, "svg") && !token.selfClosing) {
        depth++;
      } else if (matchesTagAt(html, lt + 1, "foreignobject") && !token.selfClosing) {
        foreignDepth++;
      } else if (foreignDepth > 0) {
        i = skipRawTextTag(html, lt, i, RAW_TEXT_TAGS);
        if (i < 0) return -1;
      }
    }
  }
  return i;
}

// A real `<canvas>` element needs full outlines (including non-Latin) for synchronous `fillText`
// readback. Static `<svg><text>` keeps heavy CJK/Hangul/symbol/math faces on `.shaping.otf` unless
// an `<svg>...</svg>` block with `<text>` actually contains non-Latin characters.
function scanOutlineConsumers(
  html: string,
  docNonLatin: () => boolean,
): { outline: boolean; outlineNonLatin: boolean } {
  const hasCanvasMention = /<canvas(?=[\t\n\f\r />])/i.test(html);
  const hasSvgMention = /<svg(?=[\t\n\f\r />])/i.test(html);
  const hasSvgTextMention = hasSvgMention && /<text(?=[\t\n\f\r />])/i.test(html);
  const hasSrcdocMention =
    /<iframe(?=[\t\n\f\r />])/i.test(html) &&
    /(?:^|[\t\n\f\r /])srcdoc[\t\n\f\r ]*=[\t\n\f\r ]*(?!""|'')/i.test(html);
  if (!hasCanvasMention && !hasSvgTextMention && !hasSrcdocMention) {
    return { outline: false, outlineNonLatin: false };
  }
  if (
    (hasSrcdocMention && hasRealSrcdocIframe(html)) ||
    (hasCanvasMention && hasRealCanvasTag(html))
  ) {
    return { outline: true, outlineNonLatin: true };
  }
  if (!hasSvgTextMention) {
    return { outline: false, outlineNonLatin: false };
  }

  const docHasNonLatin = docNonLatin();
  const opens = /<svg(?=[\t\n\f\r />])/gi;
  let cursor = 0;
  let hasSvgText = false;
  for (let match = opens.exec(html); match !== null; match = opens.exec(html)) {
    const pos = match.index;
    if (pos < cursor) continue;
    const open = scanTagClose(html, pos);
    if (open.close < 0) return { outline: true, outlineNonLatin: true };
    if (open.selfClosing) {
      cursor = open.close + 1;
      continue;
    }
    const end = scanSvgEnd(html, open.close);
    if (end < 0) return { outline: true, outlineNonLatin: true };
    cursor = end;
    const block = html.slice(pos, end);
    if (!/<text[\t\n\f\r />]/i.test(block)) continue;
    hasSvgText = true;
    if (!docHasNonLatin) return { outline: true, outlineNonLatin: false };
    if (svgBlockNeedsNonLatin(block)) return { outline: true, outlineNonLatin: true };
  }
  return { outline: hasSvgText, outlineNonLatin: false };
}

// Codepoints outside NotoSans's guaranteed Latin/Greek/Cyrillic, Latin Extended Additional
// (U+1E00-U+1EFF), General Punctuation (U+2000-U+206F), and Currency Symbols (U+20A0-U+20CF);
// guarded against all shipped lazy faces by `non_latin_svg_covers_every_lazily_fetched_face`.
export const NON_LATIN_SVG = /[\u0530-\u1DFF\u1F00-\u1FFF\u2070-\u209F\u20D0-\u{10FFFF}]/u;

function svgBlockNeedsNonLatin(block: string): boolean {
  if (!block.includes("&")) return NON_LATIN_SVG.test(block);
  if (hasUncommonNamedRef(block)) return true;
  const decoded = decodedCharRefsOf(block);
  return matchesEither(NON_LATIN_SVG, block, decoded);
}

/** Script face tags present in `html` or `decoded`, in registration order. */
function scriptTagsIn(html: string, decoded: string): string[] {
  if (!matchesEither(ANY_SCRIPT_RANGE, html, decoded)) return [];
  const tags: string[] = [];
  for (const { tag, range } of SCRIPT_RANGES) {
    if (matchesEither(range, html, decoded)) tags.push(tag);
  }
  return tags;
}

/** The font faces `html` wants before its first layout. */
export function scanSourceFonts(html: string): SourceFontScan {
  // Scan `html` and decoded numeric references separately so V8 never flattens a copy of `html`.
  const decoded = decodedCharRefsOf(html);
  const symbols = needsSymbols(html, decoded);
  const namedRefs = hasUncommonNamedRef(html);
  const outlines = scanOutlineConsumers(
    html,
    () => namedRefs || matchesEither(NON_LATIN_SVG, html, decoded),
  );

  return {
    outline: outlines.outline,
    outlineNonLatin: outlines.outlineNonLatin,
    symbols,
    symbols2: symbols && needsSymbols2(html, decoded),
    math: symbols && needsMath(html, decoded),
    emoji: needsEmoji(html, decoded),
    cjk: matchesEither(CJK_SCAN, html, decoded),
    cjkRegions: cjkRegionsIn(html, decoded),
    mono: needsMono(html),
    serif: needsSerif(html),
    scripts: scriptTagsIn(html, decoded),
    namedRefs,
  };
}

// A comment ends at its first `-->`. A lazy `<!--[\s\S]*?-->` may span several comments and
// backtracks exponentially on `<!----><!---->…` without a doctype.
const LEADING_COMMENTS = String.raw`(?:\s|<!--(?:(?!-->)[\s\S])*-->)*`;
const SOURCE_DOCTYPE = new RegExp(String.raw`^(${LEADING_COMMENTS})(<!doctype\b[^>]*>)`, "i");

/** The leading doctype, normalised, and the UTF-16 offset just past it. */
export function sourceDoctypeOf(html: string): { markup: string; end: number } | null {
  const match = html.match(SOURCE_DOCTYPE);
  const raw = match?.[2];
  if (!raw) return null;
  const prefix = match?.[1] ?? "";
  return { markup: normalizeDoctype(raw), end: prefix.length + raw.length };
}

/** The doctype markup normalised to `<!DOCTYPE name ...>`, or `raw` when it does not parse. */
function normalizeDoctype(raw: string): string {
  const body = raw.slice("<!doctype".length, -1).trim();
  const parsed = body.match(
    /^([^\s>]+)(?:\s+(PUBLIC|SYSTEM)\s+(?:"([^"]*)"|'([^']*)')(?:\s+(?:"([^"]*)"|'([^']*)'))?)?$/i,
  );
  if (!parsed) return raw;

  const name = parsed[1]?.toLowerCase() ?? "html";
  const keyword = parsed[2]?.toUpperCase();
  const firstId = parsed[3] ?? parsed[4];
  const secondId = parsed[5] ?? parsed[6];
  const quote = (value: string) => (value.includes('"') ? `'${value}'` : `"${value}"`);
  if (keyword === "PUBLIC" && firstId !== undefined) {
    const system = secondId === undefined ? "" : ` ${quote(secondId)}`;
    return `<!DOCTYPE ${name} PUBLIC ${quote(firstId)}${system}>`;
  }
  if (keyword === "SYSTEM" && firstId !== undefined) {
    return `<!DOCTYPE ${name} SYSTEM ${quote(firstId)}>`;
  }
  return `<!DOCTYPE ${name}>`;
}

/** Frees `source`'s bytes now rather than at the next GC. Its scans stay readable. */
export function releaseNavigateSource(source: NavigateSource): void {
  const { buffer, byteLength } = source.utf8;
  // Detach only a buffer the view owns whole; another view may share a larger one.
  if (buffer instanceof ArrayBuffer && !buffer.detached && buffer.byteLength === byteLength) {
    buffer.transfer(0);
  }
}

export type NavigateSourceScan = Omit<NavigateSource, "utf8">;

const EMPTY_SOURCE_SCAN: NavigateSourceScan = {
  fonts: {
    outline: false,
    outlineNonLatin: false,
    symbols: false,
    symbols2: false,
    math: false,
    emoji: false,
    cjk: false,
    cjkRegions: [],
    mono: false,
    serif: false,
    scripts: [],
    namedRefs: false,
  },
  eventHandlerAttributes: false,
  doctype: null,
};

/** Encodes `html` as UTF-8 with a precomputed Rust `DocScanner` scan (no JS HTML rescanning). */
export function navigateSourceFromScan(html: string, scan?: NavigateSourceScan): NavigateSource {
  return {
    utf8: new TextEncoder().encode(html),
    ...(scan ?? EMPTY_SOURCE_SCAN),
  };
}

/** `html` as UTF-8 with the JS source scans (kept for pure-Node unit tests without wasm). */
export function navigateSourceOf(html: string): NavigateSource {
  const encoder = new TextEncoder();
  const utf8 = encoder.encode(html);
  const doctype = sourceDoctypeOf(html);

  return {
    utf8,
    fonts: scanSourceFonts(html),
    eventHandlerAttributes: /\son\w+\s*=/i.test(html),
    doctype: doctype
      ? { markup: doctype.markup, utf8End: encoder.encode(html.slice(0, doctype.end)).length }
      : null,
  };
}
