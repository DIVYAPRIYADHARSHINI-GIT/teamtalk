// Focused pure/SSR presence checks. No browser, application server, database, or network needed.
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PresenceDot } from '../src/components/ui.tsx';
import { AVAILABILITY_OPTIONS, availabilityLabel, effectivePresence, presenceConnection, presenceLabel } from '../src/lib/presence.ts';
import { applyEvent, emptyLive, type Live } from '../src/store/reducer.ts';
import type { Availability, UserDto } from '../src/types.ts';

const MODES: Availability[] = ['available', 'away', 'dnd', 'in_meeting'];

describe('availability labels and effective presence', () => {
  it('offers exactly the four saved choices, with no manual offline/unknown option', () => {
    expect(AVAILABILITY_OPTIONS).toEqual([
      { value: 'available', label: 'Available' },
      { value: 'away', label: 'Away' },
      { value: 'dnd', label: 'Do not disturb' },
      { value: 'in_meeting', label: 'In a meeting' },
    ]);
  });

  it('defaults old DTOs to Available while keeping the legacy Online presentation label', () => {
    const legacy: { availability?: Availability } = {};
    expect(availabilityLabel(legacy.availability)).toBe('Available');
    expect(effectivePresence('online', legacy.availability)).toBe('available');
    expect(presenceLabel(effectivePresence('online', legacy.availability))).toBe('Online');
    expect(effectivePresence('offline', legacy.availability)).toBe('offline');
    expect(effectivePresence('unknown', legacy.availability)).toBe('unknown');
  });

  it.each(MODES)('uses %s only for a known online connection', (availability) => {
    expect(effectivePresence('online', availability)).toBe(availability);
    expect(effectivePresence('offline', availability)).toBe('offline');
    expect(effectivePresence('unknown', availability)).toBe('unknown');
  });

  it('uses complete, unambiguous labels for busy, offline, and unknown states', () => {
    expect(availabilityLabel('dnd')).toBe('Do not disturb');
    expect(presenceLabel('dnd')).toBe('Do not disturb');
    expect(presenceLabel('in_meeting')).toBe('In a meeting');
    expect(presenceLabel('away')).toBe('Away');
    expect(presenceLabel('offline')).toBe('Offline');
    expect(presenceLabel('unknown')).toBe('Status unavailable');
    expect(presenceLabel(effectivePresence('offline', 'dnd'))).toBe('Offline');
  });

  it.each([true, false])('ignores the self map entry (%s) when the local connection is down', (online) => {
    const connection = presenceConnection({ connected: false, online, self: true });
    expect(connection).toBe('offline');
    for (const mode of MODES) expect(effectivePresence(connection, mode)).toBe('offline');
  });

  it('uses the actual connected self state even before a map entry is present', () => {
    expect(presenceConnection({ connected: true, online: false, self: true })).toBe('online');
  });

  it.each([true, false])('does not claim a peer is online or offline from a stale entry (%s)', (online) => {
    const connection = presenceConnection({ connected: false, online });
    expect(connection).toBe('unknown');
    for (const mode of MODES) expect(effectivePresence(connection, mode)).toBe('unknown');
  });

  it('uses the live map for peers while connected', () => {
    expect(presenceConnection({ connected: true, online: true })).toBe('online');
    expect(presenceConnection({ connected: true, online: false })).toBe('offline');
  });

  it('does not present a known inactive account as online, even with stale live data', () => {
    for (const connected of [true, false]) {
      for (const self of [true, false]) {
        expect(presenceConnection({ connected, online: true, self, active: false })).toBe('offline');
      }
    }
  });
});

describe('PresenceDot is backward compatible and labelled', () => {
  it('retains .bg-online for the connected default/available state', () => {
    const html = renderToStaticMarkup(createElement(PresenceDot, { online: true }));
    expect(html).toContain('bg-online');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Online"');
    expect(html).toContain('title="Online"');
  });

  it.each([
    ['away', 'bg-presence-away', 'Away'],
    ['dnd', 'bg-presence-dnd', 'Do not disturb'],
    ['in_meeting', 'bg-presence-meeting', 'In a meeting'],
  ] as const)('labels a connected %s state instead of implying Available', (availability, className, label) => {
    const html = renderToStaticMarkup(createElement(PresenceDot, { online: true, availability }));
    expect(html).toContain(className);
    expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain(`title="${label}"`);
    expect(html).not.toContain('bg-online');
  });

  it.each([undefined, ...MODES])('renders solid red Offline regardless of choice %s', (availability) => {
    const html = renderToStaticMarkup(createElement(PresenceDot, { online: false, availability }));
    expect(html).toContain('bg-presence-offline');
    expect(html).toContain('aria-label="Offline"');
    expect(html).toContain('title="Offline"');
    expect(html).not.toContain('bg-online');
    expect(html).not.toContain('border-line-strong');
    expect(html).not.toContain('border-presence-unknown');
  });

  it.each(MODES)('unknown overrides cached online plus %s, without being confused with red Offline', (availability) => {
    const html = renderToStaticMarkup(createElement(PresenceDot, { online: true, unknown: true, availability }));
    expect(html).toContain('aria-label="Status unavailable"');
    expect(html).toContain('border-presence-unknown');
    expect(html).toContain('border-dashed');
    expect(html).not.toContain('bg-online');
    expect(html).not.toContain('bg-presence-offline');
  });

  it('keeps the dark sidebar ring, even when the surrounding selected row is indigo', () => {
    for (const availability of MODES) {
      const html = renderToStaticMarkup(createElement(PresenceDot, { online: true, availability, surface: 'bg-side', className: 'absolute -bottom-1 -right-1' }));
      expect(html).toMatch(/^<span[^>]*class="[^"]*rounded-full bg-side absolute -bottom-1 -right-1"/);
    }
  });

  it('avoids duplicate screen-reader names where adjacent text already labels the status', () => {
    const html = renderToStaticMarkup(createElement(PresenceDot, { online: false, decorative: true }));
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('title="Offline"');
    expect(html).not.toContain('role="img"');
    expect(html).not.toContain('aria-label=');
  });
});

describe('existing user.updated integration', () => {
  it.each(MODES)('merges %s into both me and the public user without bringing an offline user online', (availability) => {
    const user: UserDto = { id: 1, name: 'Asha', handle: 'asha', title: '', role: 'member', avatarColor: 0, isActive: true, isDemo: false, lastSeenAt: null };
    const state: Live = { ...emptyLive(), users: { 1: user }, me: { ...user, email: 'asha@example.test', settings: { notifyMode: 'all', dndEnabled: true, dndStart: 1320, dndEnd: 480 } } };
    const next = { ...state, ...applyEvent(state, { t: 'user.updated', user: { ...user, availability } }, 1000) };
    expect(next.users[1]?.availability).toBe(availability);
    expect(next.me?.availability).toBe(availability);
    expect(next.me?.settings).toEqual(state.me?.settings);
    expect(next.online).toEqual({});
    expect(state.users[1]?.availability).toBeUndefined();
  });
});

describe('presence shape contrast', () => {
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
  function tokens(selector: string): Record<string, string> {
    const start = css.indexOf(`${selector} {`);
    const block = css.slice(start, css.indexOf('}', start));
    return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)].map((match) => [match[1], match[2]]));
  }
  function luminance(hex: string): number {
    const [r, g, b] = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
      .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function contrast(a: string, b: string): number {
    const x = luminance(a);
    const y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  for (const [theme, selector] of [['light', ':root'], ['dark', '.dark']] as const) {
    it(`meets 3:1 for every presence shape on its ${theme} background and sidebar rings`, () => {
      const values = tokens(selector);
      // The selected sidebar row deliberately retains bg-side around the dot, not side-active.
      for (const shape of ['online', 'presence-away', 'presence-dnd', 'presence-meeting', 'presence-offline', 'presence-unknown']) {
        for (const surface of ['bg', 'side']) {
          expect(values[shape], `${shape} token`).toMatch(/^#[0-9a-f]{6}$/);
          expect(values[surface], `${surface} token`).toMatch(/^#[0-9a-f]{6}$/);
          expect(contrast(values[shape]!, values[surface]!), `${shape} on ${surface}`).toBeGreaterThanOrEqual(3);
        }
      }
    });

    it(`uses a clearly red (not grey or green) ${theme} offline color`, () => {
      const hex = tokens(selector)['presence-offline']!;
      const [r, g, b] = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16)) as [number, number, number];
      expect(r).toBeGreaterThan(g * 1.5);
      expect(r).toBeGreaterThan(b * 1.5);
    });
  }
});
