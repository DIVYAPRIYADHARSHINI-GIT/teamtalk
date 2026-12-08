// Presentation-only tests. Browser/real-DB authorization is covered separately, not mocked as passed here.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PermissionRules, AuditEvents } from '../src/components/AdminAccess.tsx';
import { AUDIT_ACTIONS, AUDIT_ACTION_LABELS, auditChangeText, mergeAuditEvents } from '../src/lib/admin-access.ts';
import type { AdminAuditEventDto, AdminPermissionsResponse } from '../src/types.ts';

const event = (patch: Partial<AdminAuditEventDto> = {}): AdminAuditEventDto => ({
  id: 7, createdAt: '2026-12-08T04:00:00.000Z', action: 'account.role_changed', actorId: 1,
  actorName: 'Fixture Admin', targetId: 2, targetName: 'Fixture Member', changes: { role: { from: 'member', to: 'admin' } }, ...patch,
});
const rules: AdminPermissionsResponse = { roles: ['admin', 'member'], notice: 'Fixture: resource membership still applies.', rules: [
  { id: 'content.read', action: 'Read private conversations', admin: 'Joined conversations only', member: 'Joined conversations only', boundary: 'No admin exception for other people’s DMs.' },
  { id: 'accounts.manage', action: 'Manage account roles', admin: 'Allowed', member: 'Not allowed', boundary: 'No self-promotion or removal of the last eligible admin.' },
] };

describe('permission overview presentation', () => {
  it('renders both existing roles and their resource boundaries', () => {
    const html = renderToStaticMarkup(createElement(PermissionRules, { data: rules }));
    expect(html).toContain('Admin and Member permission rules');
    expect(html).toContain('No admin exception for other people’s DMs.');
    expect(html).toContain('Not allowed');
    expect(html).not.toContain('Owner role');
  });
  it('is informational, not a local role/permission editor', () => {
    const html = renderToStaticMarkup(createElement(PermissionRules, { data: rules }));
    expect(html).not.toMatch(/<(?:input|select|button)\b/);
    expect(html).toContain('Roles are assigned by administrators, not chosen at sign-in.');
  });
  it('renders server policy text as text, not HTML markup', () => {
    const html = renderToStaticMarkup(createElement(PermissionRules, { data: { ...rules, notice: '<b>Policy text</b>' } }));
    expect(html).toContain('&lt;b&gt;Policy text&lt;/b&gt;');
    expect(html).not.toContain('<b>Policy text</b>');
  });
});

describe('bounded audit presentation', () => {
  it.each(AUDIT_ACTIONS)('has a clear label for %s', (action) => {
    const html = renderToStaticMarkup(createElement(AuditEvents, { events: [event({ action, changes: {} })] }));
    expect(html).toContain(AUDIT_ACTION_LABELS[action]);
  });
  it('describes role and active-state changes using fixed labels', () => {
    expect(auditChangeText(event())).toBe('Role: Member → Admin');
    expect(auditChangeText(event({ action: 'account.deactivated', changes: { active: { from: true, to: false } } }))).toBe('Access: Active → Deactivated');
  });
  it('does not dump arbitrary change-object values', () => {
    const changes = { fields: ['name', 'title', 'name'], unexpected: 'unrendered-fixture-marker' };
    const text = auditChangeText(event({ action: 'account.profile_changed', changes: changes as AdminAuditEventDto['changes'] }));
    expect(text).toBe('Name, Job title updated; previous/new values are not logged.');
    expect(text).not.toContain('unrendered-fixture-marker');
  });
  it('ignores unrecognized profile field names', () => {
    const text = auditChangeText(event({ action: 'account.profile_changed', changes: { fields: ['title', 'unapproved-field'] as never } }));
    expect(text).toContain('Job title updated');
    expect(text).not.toContain('unapproved-field');
  });
  it('uses fixed fallback labels for unknown role values', () => {
    const text = auditChangeText(event({ changes: { role: { from: 'unrecognized-role', to: 'member' } as never } }));
    expect(text).toBe('Role: Unknown role → Member');
  });
  it('escapes identity snapshots and never creates editable audit controls', () => {
    const html = renderToStaticMarkup(createElement(AuditEvents, { events: [event({ actorName: '<Admin>', targetName: '<Target & Name>' })] }));
    expect(html).toContain('&lt;Admin&gt;');
    expect(html).toContain('&lt;Target &amp; Name&gt;');
    expect(html).not.toMatch(/<(?:input|select|button)\b/);
  });
  it('keeps names when identity references are null and labels genuinely missing names', () => {
    const html = renderToStaticMarkup(createElement(AuditEvents, { events: [event({ actorId: null, targetId: null, actorName: 'Historical name', targetName: '' })] }));
    expect(html).toContain('Historical name');
    expect(html).toContain('Unavailable account');
    expect(html).not.toContain('account null');
  });
  it('uses a semantic event list and timestamp', () => {
    const html = renderToStaticMarkup(createElement(AuditEvents, { events: [event()] }));
    expect(html).toContain('aria-label="Account audit events"');
    expect(html).toContain('<time');
    expect(html).toContain('2026-12-08T04:00:00.000Z');
  });
  it('does not crash or echo an invalid timestamp', () => {
    const html = renderToStaticMarkup(createElement(AuditEvents, { events: [event({ createdAt: 'invalid-time-fixture' })] }));
    expect(html).toContain('Time unavailable');
    expect(html).not.toContain('invalid-time-fixture');
  });
});

describe('audit cursor page merging', () => {
  it('orders newest IDs first and deduplicates overlapping pages', () => {
    const merged = mergeAuditEvents([event({ id: 9 }), event({ id: 7 })], [event({ id: 7 }), event({ id: 4 })]);
    expect(merged.map(item => item.id)).toEqual([9, 7, 4]);
  });
  it('does not overwrite a previously seen immutable event', () => {
    const first = event({ targetName: 'First snapshot' });
    expect(mergeAuditEvents([first], [event({ targetName: 'Different snapshot' })])[0]).toBe(first);
  });
  it('does not mutate input arrays', () => {
    const left = [event({ id: 3 })], right = [event({ id: 8 })];
    mergeAuditEvents(left, right);
    expect(left.map(item => item.id)).toEqual([3]);
    expect(right.map(item => item.id)).toEqual([8]);
  });
});
