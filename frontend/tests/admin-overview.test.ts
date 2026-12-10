// Presentation/SSR and callback-wiring checks only, using synthetic DTOs. No browser, server or DB.
// The destructive reset is never invoked; its confirmation is checked from source instead.
import { readFileSync } from 'node:fs';
import { Children, createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminOverviewContent, AdminPage } from '../src/components/AdminPage.tsx';
import { Button } from '../src/components/ui.tsx';
import { api } from '../src/lib/api.ts';
import { formatFull } from '../src/lib/format.ts';
import { useApp } from '../src/store/store.ts';
import type { AdminOverviewDto, MeDto } from '../src/types.ts';

// Read the current fixture instead of Zustand's initial SSR snapshot; retain the real store methods.
vi.mock('../src/store/store.ts', async (original) => {
  const actual = await original<typeof import('../src/store/store.ts')>();
  return { ...actual, useApp: Object.assign(<T>(selector: (state: ReturnType<typeof actual.useApp.getState>) => T) => selector(actual.useApp.getState()), actual.useApp) };
});
vi.mock('../src/components/ui.tsx', async (original) => ({
  ...await original<typeof import('../src/components/ui.tsx')>(),
  useNow: () => new Date('2026-12-09T06:30:00.000Z'),
}));

const data: AdminOverviewDto = {
  users: { total: 25, active: 19, admins: 4 }, channels: { total: 14, archived: 3 }, messages: 123456,
  files: { count: 7, bytes: 5 * 1024 * 1024, limitBytes: 20 * 1024 * 1024 }, online: 7,
  demoMode: true, version: '2.3.4-fixture', startedAt: '2026-12-09T06:00:00.000Z', clientIp: '203.0.113.27',
};
const person: MeDto = {
  id: 1, name: 'Fixture Admin', handle: 'fixture-admin', title: '', role: 'admin', avatarColor: 0,
  isActive: true, isDemo: false, lastSeenAt: null, email: 'fixture-admin@example.test',
  settings: { notifyMode: 'all', dndEnabled: false, dndStart: 1320, dndEnd: 480 },
};
type OverviewProps = ComponentProps<typeof AdminOverviewContent>;
const props = (patch: Partial<OverviewProps> = {}): OverviewProps => ({
  data, now: new Date('2026-12-09T06:30:00.000Z'), fileMaxBytes: 5 * 1024 * 1024, resetting: false,
  onReset: () => { throw new Error('Presentation tests must never invoke demo reset.'); },
  onTab: () => {}, onTasks: () => {}, ...patch,
});
const render = (patch: Partial<OverviewProps> = {}) => renderToStaticMarkup(createElement(AdminOverviewContent, props(patch)));
const renderPage = () => renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/admin'] }, createElement(AdminPage)));
const source = readFileSync(new URL('../src/components/AdminPage.tsx', import.meta.url), 'utf8');
const initial = useApp.getState();
beforeEach(() => { useApp.setState({ ...initial, me: person }); });
afterEach(() => { vi.restoreAllMocks(); useApp.setState(initial, true); });

// Preserve the existing e2e contract: a metric label paragraph immediately precedes its value.
const metrics = (html: string) => Object.fromEntries([...html.matchAll(/<p[^>]*>(Members|Online now|Channels|Messages)<\/p><p[^>]*>([^<]*)<\/p>/g)].map((match) => [match[1], match[2]]));
type ActionProps = { children?: ReactNode; onClick?: () => void; variant?: string; busy?: boolean };
function elements(node: ReactNode): ReactElement<ActionProps>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<ActionProps>(child) ? [child, ...elements(child.props.children)] : []);
}
function action(tree: ReactNode, label: string) {
  const result = elements(tree).find((node) => (node.type === 'button' || node.type === Button) && renderToStaticMarkup(node).includes(label));
  if (!result) throw new Error(`Missing action: ${label}`);
  return result;
}

describe('Admin overview presentation', () => {
  it('uses the shared theme hooks and gives each existing metric a decorative icon', () => {
    const html = render();
    for (const className of ['admin-hero', 'admin-kicker', 'admin-heading', 'admin-description', 'admin-hero-action', 'admin-stat-value', 'admin-surface', 'admin-section-heading', 'admin-quick-action']) expect(html).toContain(className);
    expect(html).toContain('Workspace oversight');
    expect(html.match(/class="admin-stat-card\b/g)).toHaveLength(4);
    expect(html.match(/class="admin-stat-icon[^"]*" aria-hidden="true"/g)).toHaveLength(4);
  });

  it('renders only the existing DTO-derived metric values and retains their selectors', () => {
    const html = render();
    expect(metrics(html)).toEqual({ Members: '19', 'Online now': '7', Channels: '11', Messages: '1,23,456' });
    expect(html).toContain('4 admins · 6 deactivated');
    expect(html).toContain('3 archived');
  });

  it('shows genuine zeros rather than example counts or trends', () => {
    const empty: AdminOverviewDto = { ...data, users: { total: 0, active: 0, admins: 0 }, channels: { total: 0, archived: 0 }, messages: 0, online: 0, files: { count: 0, bytes: 0, limitBytes: 0 } };
    const html = render({ data: empty });
    expect(metrics(html)).toEqual({ Members: '0', 'Online now': '0', Channels: '0', Messages: '0' });
    expect(html).toContain('0 files shared');
    expect(html).not.toMatch(/NaN|Infinity|[+]\d+%/);
  });

  it('keeps storage totals and the exact upload-limit warning', () => {
    const html = render();
    expect(html).toContain('<strong>5.0 MB</strong> of 20.0 MB used (25%) · 7 files shared');
    expect(html).toContain('Uploads are refused once the limit is reached. Each file can be up to 5.0 MB.');
    expect(html).toContain('aria-label="25% of the file storage is used"');
  });

  it.each([
    { bytes: 0, limit: 1000, percent: 0, width: 0, tone: 'bg-accent' },
    { bytes: 1, limit: 1000, percent: 0, width: 1, tone: 'bg-accent' },
    { bytes: 900, limit: 1000, percent: 90, width: 90, tone: 'bg-danger-solid' },
    { bytes: 1500, limit: 1000, percent: 100, width: 100, tone: 'bg-danger-solid' },
    { bytes: 0, limit: 0, percent: 0, width: 0, tone: 'bg-accent' },
  ])('preserves the bounded storage meter for $bytes / $limit bytes', ({ bytes, limit, percent, width, tone }) => {
    const html = render({ data: { ...data, files: { ...data.files, bytes, limitBytes: limit } } });
    expect(html).toContain(`aria-label="${percent}% of the file storage is used"`);
    const fill = html.match(/<div[^>]+role="img"[^>]*>(<div[^>]*><\/div>)<\/div>/)?.[1];
    expect(fill).toContain(`width:${width}%`);
    expect(fill).toContain(tone);
  });

  it('keeps the real server version, start time, mode and address', () => {
    const html = render();
    for (const text of ['Server', 'Version 2.3.4-fixture', 'Started 30 min ago', 'Mode', 'Demo workspace', 'Your address, as the server sees it', data.clientIp]) expect(html).toContain(text);
    expect(html).toContain(`title="${formatFull(data.startedAt)}"`);
    expect(render({ data: { ...data, clientIp: '' } })).toContain('>unknown</dd>');
  });

  it('renders server-supplied strings as text, not markup', () => {
    const html = render({ data: { ...data, version: '<fixture-version>', clientIp: '<address & host>' } });
    expect(html).toContain('&lt;fixture-version&gt;');
    expect(html).toContain('&lt;address &amp; host&gt;');
    expect(html).not.toContain('<fixture-version>');
  });

  it('provides real navigation callbacks for members, permissions and tasks without invoking reset', () => {
    const onTab = vi.fn(), onTasks = vi.fn();
    const tree = AdminOverviewContent(props({ onTab, onTasks }));
    for (const label of ['Manage members', 'Review access', 'Task management']) {
      const control = action(tree, label);
      expect(control.props.onClick).toBeTypeOf('function');
      control.props.onClick!(); // Presentation callback only, not a browser click or a real request.
    }
    expect(onTab.mock.calls).toEqual([['members'], ['permissions']]);
    expect(onTasks).toHaveBeenCalledExactlyOnceWith();
    expect(source).toContain("onTasks={() => go('/tasks')}");
    expect(source).toContain('<OverviewTab onTab={openTab} />');
  });

  it('retains the public-demo warning and a disabled danger reset while busy, without running it', () => {
    const supplied = props({ resetting: true });
    const tree = AdminOverviewContent(supplied);
    const reset = action(tree, 'Reset demo data');
    expect(reset.props).toMatchObject({ variant: 'danger', busy: true, onClick: supplied.onReset });
    expect(renderToStaticMarkup(reset)).toContain('disabled=""');
    expect(renderToStaticMarkup(tree)).toContain('The demo logins are public, so anyone can post here. Reset puts the workspace back to its sample data.');
  });

  it('does not expose the demo reset or demo warning in normal mode', () => {
    const html = render({ data: { ...data, demoMode: false } });
    expect(html).toContain('Normal workspace');
    expect(html).not.toContain('Reset demo data');
    expect(html).not.toContain('The demo logins are public');
  });

  it('preserves the exact destructive confirmation and its cancel guard (source-only check)', () => {
    const reset = source.slice(source.indexOf('const reset = async () =>'), source.indexOf('  if (!data) return'));
    expect(reset).toContain("title: 'Reset the demo workspace?'");
    expect(reset).toContain("body: 'Every message, file and account added since the start is deleted and the sample data is loaded again. Everyone, including you, is signed out.'");
    expect(reset).toContain("confirmLabel: 'Reset demo'");
    expect(reset).toMatch(/await askConfirm\([\s\S]*danger: true,[\s\S]*if \(!ok\) return;[\s\S]*api\.post\('\/api\/admin\/demo\/reset'\)/);
  });
});

describe('Admin shell static accessibility', () => {
  it('keeps the exact page title, section labels, disclosure and mobile drawer control', () => {
    const html = renderPage();
    expect(html).toMatch(/<h1[^>]*>Admin panel<\/h1>/);
    expect(html).toContain('role="tablist" aria-label="Admin sections"');
    expect([...html.matchAll(/<button[^>]*role="tab"[^>]*>([^<]+)<\/button>/g)].map((match) => match[1])).toEqual(['Overview', 'Members', 'Channels', 'Export history', 'Permissions', 'Audit history']);
    expect(html).toContain('Only workspace admins can see this page');
    expect(html).toContain('aria-label="Open the list of conversations"');
    expect(html).toContain('admin-toolbar');
    expect(html).toContain('admin-tabs');
  });

  it('links the active tab and focusable panel by exact IDs while preserving the panel label selector', () => {
    const html = renderPage();
    const selected = html.match(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>/)?.[0] ?? '';
    const panel = html.match(/<div[^>]*role="tabpanel"[^>]*>/)?.[0] ?? '';
    const tabId = selected.match(/\bid="([^"]+)"/)?.[1];
    const panelId = panel.match(/\bid="([^"]+)"/)?.[1];
    expect(tabId).toBeTruthy();
    expect(panelId).toBeTruthy();
    expect(selected).toContain(`aria-controls="${panelId}"`);
    expect(panel).toContain(`aria-labelledby="${tabId}"`);
    expect(panel).toContain('aria-label="Overview"');
    expect(panel).toContain('tabindex="0"');
    expect(html.match(/aria-controls=/g)).toHaveLength(1);
  });

  it.each(['member', null] as const)('does not render Admin content for %s (presentation guard only)', (role) => {
    useApp.setState({ me: role ? { ...person, role } : null });
    const html = renderPage();
    expect(html).not.toContain('Admin sections');
    expect(html).not.toContain('Admin panel');
  });

  it('makes no API calls during static rendering (not a browser data-loading assertion)', () => {
    const get = vi.spyOn(api, 'get').mockRejectedValue(new Error('No requests allowed in static tests.'));
    const post = vi.spyOn(api, 'post').mockRejectedValue(new Error('No mutations allowed in static tests.'));
    render();
    renderPage();
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
