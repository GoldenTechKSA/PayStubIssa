import { describe, expect, it } from 'vitest';
import { BOT_UA_EXCEPTIONS, BOT_UA_PATTERNS, deviceOf, isBotUa, sourceLabel, sourceOf } from '../src/admin/visit-classify';
import { BOT_UA_PATTERNS as REEXPORTED } from '../src/admin/metrics/attention';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const CUBOT = 'Mozilla/5.0 (Linux; Android 13; CUBOT KINGKONG) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

describe('deviceOf', () => {
  it('classifies the common agents', () => {
    expect(deviceOf(IPHONE)).toBe('phone');
    expect(deviceOf(ANDROID)).toBe('phone');
    expect(deviceOf(IPAD)).toBe('tablet');
    expect(deviceOf(ANDROID_TABLET)).toBe('tablet');
    expect(deviceOf(WINDOWS)).toBe('desktop');
    expect(deviceOf(null)).toBe('unknown');
    expect(deviceOf('')).toBe('unknown');
  });
});

describe('isBotUa', () => {
  it('spots robots and spares the Cubot phone', () => {
    expect(isBotUa('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toBe(true);
    expect(isBotUa('Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)')).toBe(true);
    expect(isBotUa('SomethingBot/1.0')).toBe(true);
    expect(isBotUa('Mozilla/5.0 HeadlessChrome/120.0')).toBe(true);
    expect(isBotUa('Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)')).toBe(true);
    expect(isBotUa('Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1 (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)')).toBe(true);
    expect(isBotUa('FooBot 1.0')).toBe(true);
    expect(isBotUa(CUBOT)).toBe(false);
    expect(deviceOf(CUBOT)).toBe('phone');
    expect(isBotUa(WINDOWS)).toBe(false);
    expect(isBotUa(null)).toBe(false);
  });
  it('keeps the list lower-case substrings and re-exports it from attention', () => {
    expect(REEXPORTED).toBe(BOT_UA_PATTERNS);
    expect(BOT_UA_PATTERNS).toEqual(['bot', 'crawl', 'spider', 'headless', 'lighthouse', 'pingdom', 'uptime', 'monitor']);
    expect(BOT_UA_EXCEPTIONS).toEqual(['cubot']);
    for (const p of BOT_UA_PATTERNS) expect(p).toBe(p.toLowerCase());
  });
});

describe('sourceOf', () => {
  it('uses a campaign tag first, lower-cased', () => {
    expect(sourceOf({ utmSource: 'Reddit', referrerHost: 'www.google.com' })).toBe('campaign:reddit');
  });
  it('groups search and social families', () => {
    for (const h of ['www.google.com', 'google.co.uk', 'google.com.au', 'google.de']) expect(sourceOf({ referrerHost: h })).toBe('google');
    expect(sourceOf({ referrerHost: 'www.bing.com' })).toBe('bing');
    expect(sourceOf({ referrerHost: 'duckduckgo.com' })).toBe('duckduckgo');
    expect(sourceOf({ referrerHost: 'search.yahoo.com' })).toBe('yahoo');
    expect(sourceOf({ referrerHost: 'uk.search.yahoo.com' })).toBe('yahoo');
    for (const h of ['l.facebook.com', 'm.facebook.com', 'lm.facebook.com', 'facebook.com', 'fb.com']) expect(sourceOf({ referrerHost: h })).toBe('facebook');
    expect(sourceOf({ referrerHost: 'l.instagram.com' })).toBe('instagram');
    for (const h of ['old.reddit.com', 'out.reddit.com', 'reddit.com']) expect(sourceOf({ referrerHost: h })).toBe('reddit');
    for (const h of ['t.co', 'x.com', 'twitter.com']) expect(sourceOf({ referrerHost: h })).toBe('x');
    expect(sourceOf({ referrerHost: 'www.tiktok.com' })).toBe('tiktok');
  });
  it('does not match look-alike hosts', () => {
    expect(sourceOf({ referrerHost: 'yahoo.evil.example' })).toBe('yahoo.evil.example');
    expect(sourceOf({ referrerHost: 'yahoo.com.evil.example' })).toBe('yahoo.com.evil.example');
    expect(sourceOf({ referrerHost: 'notgoogle.com' })).toBe('notgoogle.com');
    expect(sourceOf({ referrerHost: 'google.com.evil.example' })).toBe('google.com.evil.example');
    expect(sourceOf({ referrerHost: 'notfacebook.com' })).toBe('notfacebook.com');
    expect(sourceOf({ referrerHost: 'search.yahoo.co.jp' })).toBe('yahoo');
  });
  it('falls back to direct, the bare host, or other', () => {
    expect(sourceOf({})).toBe('direct');
    expect(sourceOf({ referrerHost: null, utmSource: null })).toBe('direct');
    expect(sourceOf({ referrerHost: 'www.someblog.com' })).toBe('someblog.com');
    expect(sourceOf({ referrerHost: 'bad host!' })).toBe('other');
    expect(sourceOf({ referrerHost: 'x'.repeat(100) + '.com' })).toBe('other');
  });
  it('always yields a safe vocabulary value', () => {
    expect(sourceOf({ utmSource: 'A'.repeat(80) })).toBe('other');
    expect(sourceOf({ utmSource: 'a b' })).toBe('other');
  });
});

describe('sourceLabel', () => {
  it('gives plain labels', () => {
    expect(sourceLabel('google')).toBe('Google search');
    expect(sourceLabel('campaign:reddit')).toBe('Campaign: reddit');
    expect(sourceLabel('direct')).toBe('Direct / typed in');
    expect(sourceLabel('unknown')).toBe('Unknown');
    expect(sourceLabel('other')).toBe('Other');
    expect(sourceLabel('someblog.com')).toBe('someblog.com');
  });
});
