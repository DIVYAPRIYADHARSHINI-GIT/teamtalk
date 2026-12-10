// Presentation boundary only; these tests do not authorize access or replace rendered QA.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AdminAppearanceProvider, hasAdminDashboardAppearance, useAdminAppearance, workspaceAppearanceLabel } from '../src/lib/admin-appearance.tsx';
import { selectedTaskTab } from '../src/lib/task-utils.ts';
import { Dialog } from '../src/components/ui.tsx';
import type { TaskContextResponse } from '../src/types.ts';

function taskContext(admin = false, scopes: TaskContextResponse['access']['scopes'] = admin ? ['mine', 'all'] : ['mine']): TaskContextResponse {
  const employee = { id: 1, name: 'Fixture', handle: 'fixture', title: '', avatarColor: 0, isActive: true, isDemo: false };
  return { access: { isAdmin: admin, isHr: false, scopes, canAssign: admin },
    hierarchy: { employee, teamLead: null, manager: null, higherManager: null, hrAccess: false, revision: 0, updatedAt: null },
    people: [employee], assignable: [], demoMode: false, notice: '' };
}

describe('Admin-only visual scope', () => {
  it.each([
    [true, true, 'Admin · demo workspace'],
    [true, false, 'Administrator workspace'],
    [false, true, 'TeamTalk · demo workspace'],
    [false, false, 'TeamTalk'],
  ] as const)('preserves the demo distinction for Admin appearance %s and demo mode %s', (admin, demo, label) => {
    expect(workspaceAppearanceLabel(admin, demo)).toBe(label);
  });
  it.each(['/admin', '/tasks', '/admin/', '/tasks/'])('applies only to a ready active Admin dashboard: %s', path => {
    expect(hasAdminDashboardAppearance('admin', true, 'ready', path)).toBe(true);
    expect(hasAdminDashboardAppearance('member', true, 'ready', path)).toBe(false);
    expect(hasAdminDashboardAppearance(undefined, true, 'ready', path)).toBe(false);
    expect(hasAdminDashboardAppearance('admin', false, 'ready', path)).toBe(false);
  });
  it.each(['boot', 'loading', 'signedOut', 'failed'])('never changes the public login/loading UI in phase %s', phase => {
    expect(hasAdminDashboardAppearance('admin', true, phase, '/tasks')).toBe(false);
  });
  it.each(['/', '/c/1', '/calls', '/updates', '/meta-ai', '/verify-email', '/administrator', '/tasks-extra'])('leaves unrelated workspace routes unchanged: %s', path => {
    expect(hasAdminDashboardAppearance('admin', true, 'ready', path)).toBe(false);
  });
  it('defaults to the employee appearance outside an explicitly active provider', () => {
    function Probe() { return createElement('span', null, useAdminAppearance() ? 'admin' : 'default'); }
    expect(renderToStaticMarkup(createElement(Probe))).toBe('<span>default</span>');
    expect(renderToStaticMarkup(createElement(AdminAppearanceProvider, { active: false, children: createElement(Probe) }))).toBe('<span>default</span>');
    expect(renderToStaticMarkup(createElement(AdminAppearanceProvider, { active: true, children: createElement(Probe) }))).toBe('<span>admin</span>');
  });
  it('marks Admin dialogs without altering the employee dialog class list', () => {
    const modal = createElement(Dialog, { title: 'Fixture dialog', onClose: () => {}, children: 'Fixture content' });
    const employee = renderToStaticMarkup(createElement(AdminAppearanceProvider, { active: false, children: modal }));
    const admin = renderToStaticMarkup(createElement(AdminAppearanceProvider, { active: true, children: modal }));
    expect(employee).not.toContain('admin-theme'); expect(admin).toContain('admin-theme');
    expect(employee).toContain('role="dialog"'); expect(admin).toContain('role="dialog"');
  });
});

describe('server-scoped Admin task default', () => {
  it('opens All tasks for Admin only when the server actually supplies that scope', () => {
    expect(selectedTaskTab(taskContext(true), null)).toBe('all');
    expect(selectedTaskTab(taskContext(true, ['mine']), null)).toBe('mine');
  });
  it('leaves employee, Manager and HR member defaults unchanged', () => {
    expect(selectedTaskTab(taskContext(), null)).toBe('mine');
    expect(selectedTaskTab(taskContext(false, ['mine', 'team']), null)).toBe('mine');
    const hr = taskContext(false, ['mine', 'all']); hr.access.isHr = true;
    expect(selectedTaskTab(hr, null)).toBe('mine');
  });
  it('preserves an explicit personal/performance navigation choice across revalidation', () => {
    expect(selectedTaskTab(taskContext(true), 'mine')).toBe('mine');
    expect(selectedTaskTab(taskContext(true), 'admin')).toBe('admin');
    expect(selectedTaskTab(taskContext(true), 'hierarchy')).toBe('hierarchy');
  });
  it('drops a formerly privileged choice after the server removes access', () => {
    expect(selectedTaskTab(taskContext(), 'all')).toBe('mine');
    expect(selectedTaskTab(taskContext(), 'admin')).toBe('mine');
    expect(selectedTaskTab(taskContext(), 'team')).toBe('mine');
  });
});

const shared = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
const adminCss = readFileSync(new URL('../src/admin.css', import.meta.url), 'utf8');
function tokens(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`); expect(start).toBeGreaterThanOrEqual(0);
  const block = css.slice(start, css.indexOf('}', start));
  return Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)].map(match => [match[1]!, match[2]!]));
}
function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}
function contrast(a: string, b: string): number { const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y); return (high! + 0.05) / (low! + 0.05); }

describe('scoped color contract', () => {
  it('keeps the entire published employee stylesheet byte-identical apart from the new scoped import', () => {
    const withoutImport = shared.replace("@import './admin.css';\n", '');
    expect(createHash('sha256').update(withoutImport).digest('hex')).toBe('ec6e87af6628da381479a599b0d601276cc03098e9a7f226c15958cdea8f9b3f');
  });
  it('has no unscoped selector or root/body/global preference mutation in Admin CSS', () => {
    const stripped = adminCss.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const block of stripped.split('}').filter(part => part.trim())) {
      const selectors = block.slice(0, block.indexOf('{')).split(',').map(s => s.trim());
      expect(selectors.every(s => s.startsWith('.admin-theme') || s.startsWith('.dark .admin-theme'))).toBe(true);
    }
  });
  for (const [mode, base, selector] of [['light', ':root', '.admin-theme'], ['dark', '.dark', '.dark .admin-theme']] as const) {
    it(`keeps text readable and meaningful shapes distinct in the ${mode} Admin palette`, () => {
      const t = { ...tokens(shared, base), ...tokens(adminCss, selector) };
      const textPairs: [string, string][] = [
        ...['fg', 'fg-soft', 'fg-mute', 'accent-text'].flatMap(fg => ['bg', 'soft', 'mute', 'accent-soft'].map(bg => [fg, bg] as [string, string])),
        ...['accent', 'accent-hover', 'side-active'].map(bg => ['accent-fg', bg] as [string, string]),
        ...['side-fg', 'side-mute'].flatMap(fg => ['side', 'side-hover'].map(bg => [fg, bg] as [string, string])),
        ['fg', 'warn-soft'], ['fg', 'danger-soft'], ['fg', 'success-soft'], ['danger', 'bg'], ['success', 'bg'], ['warn', 'bg'],
      ];
      for (const [fg, bg] of textPairs) expect(contrast(t[fg]!, t[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      for (const [fg, bg] of [['line-strong', 'bg'], ['line-strong', 'soft'], ['accent', 'bg'], ['online', 'side']] as const) expect(contrast(t[fg]!, t[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    });
  }
  it('checks the fixed navy hero and its text/action pairs', () => {
    for (const fg of ['#f5f9ff', '#c8d8e7', '#7de2d1']) expect(contrast(fg, '#10243a')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#ffffff', '#0f766e')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#ffffff', '#115e59')).toBeGreaterThanOrEqual(4.5);
  });
});
