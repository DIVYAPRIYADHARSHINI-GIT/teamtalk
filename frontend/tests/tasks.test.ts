// Pure utilities/static markup only. These do not prove backend authorization or browser behavior.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HierarchyCards, PerformanceCards, TaskAccessEvents, TaskCard, TaskPagination, TaskSummary, TaskTime, TaskWriteNotice } from '../src/components/tasks/TaskViews.tsx';
import { Tabs } from '../src/components/ui.tsx';
import { toLocalInput } from '../src/lib/format.ts';
import { activeAssignees, canChangeAccount, localDueToIso, manualRatingLabel, progressForStatus, progressProblem, reviewProblem, taskDraftProblems, taskIsOverdue, taskMetadata, taskTabs, type TaskDraft } from '../src/lib/task-utils.ts';
import type { ReportingHierarchyDto, TaskAccessEventDto, TaskContextResponse, TaskPersonDto, TaskSummaryDto, WorkTaskDto } from '../src/types.ts';

const person = (id = 1, patch: Partial<TaskPersonDto> = {}): TaskPersonDto => ({ id, name: `Fixture person ${id}`, handle: `fixture${id}`, title: 'Fixture role', avatarColor: 0, isActive: true, isDemo: false, ...patch });
const hierarchy: ReportingHierarchyDto = { employee: person(), teamLead: null, manager: null, higherManager: null, hrAccess: false, revision: 0, updatedAt: null };
const context = (patch: Partial<TaskContextResponse> = {}): TaskContextResponse => ({ access: { isAdmin: false, isHr: false, scopes: ['mine'], canAssign: false }, hierarchy, people: [person()], assignable: [], demoMode: false, notice: 'Fixture policy', ...patch });
const draft: TaskDraft = { title: 'Fixture task', description: '', priority: 'normal', dueLocal: '' };
const summary: TaskSummaryDto = { total: 0, todo: 0, inProgress: 0, blocked: 0, done: 0, overdue: 0, reviewed: 0, averageRating: null };
const task = (patch: Partial<WorkTaskDto> = {}): WorkTaskDto => ({ id: 17, title: 'Fixture task', description: '', assignee: person(), assignedBy: person(2), status: 'todo', priority: 'normal', progress: 0, dueAt: null, createdAt: '2026-12-08T04:00:00.000Z', updatedAt: '2026-12-08T04:00:00.000Z', completedAt: null, revision: 1, evaluation: null, permissions: { canEdit: false, canProgress: true, canEvaluate: false }, ...patch });
const now = new Date('2026-12-08T06:00:00.000Z');

describe('server-derived task UI options', () => {
  it('shows only own tasks and hierarchy without additional scopes', () => {
    expect(taskTabs(context()).map((tab) => tab.label)).toEqual(['Tasks assigned to you', 'My hierarchy']);
  });
  it('uses explicit HR/all and team scopes without inventing assignment authority', () => {
    const hr = context({ access: { isAdmin: false, isHr: true, scopes: ['mine', 'team', 'all'], canAssign: false }, assignable: [person(2)] });
    expect(taskTabs(hr).map((tab) => tab.label)).toEqual(['Tasks assigned to you', 'Team tasks', 'HR overall view', 'My hierarchy']);
    expect(activeAssignees(hr)).toEqual([]);
  });
  it('shows reporting administration only for a server Admin context', () => {
    const admin = context({ access: { isAdmin: true, isHr: false, scopes: ['mine', 'all'], canAssign: true } });
    expect(taskTabs(admin).map((tab) => tab.label)).toContain('All tasks');
    expect(taskTabs(admin).at(-1)?.label).toBe('Reporting administration');
  });
  it('does not use the readable directory as an assignable directory or include inactive assignees', () => {
    const allowed = context({ access: { isAdmin: false, isHr: false, scopes: ['mine', 'team'], canAssign: true }, people: [person(1), person(2), person(3)], assignable: [person(2), person(3, { isActive: false })] });
    expect(activeAssignees(allowed).map((entry) => entry.id)).toEqual([2]);
  });
  it('protects self and demo-account activation controls', () => {
    expect(canChangeAccount(person(1), 1)).toBe(false);
    expect(canChangeAccount(person(2, { isDemo: true }), 1)).toBe(false);
    expect(canChangeAccount(person(2, { isActive: false }), 1)).toBe(true);
  });
  it('marks the actual selected tab, not just a label', () => {
    const html = renderToStaticMarkup(createElement(Tabs, { tabs: taskTabs(context()), value: 'hierarchy', onChange: () => {}, label: 'Task sections' }));
    expect(html).toMatch(/aria-selected="true"[^>]*>My hierarchy/);
    expect(html).toMatch(/aria-selected="false"[^>]*>Tasks assigned to you/);
  });
  it('makes only the selected tab tabbable and associates it with the current panel', () => {
    const html = renderToStaticMarkup(createElement(Tabs, { tabs: taskTabs(context()), value: 'hierarchy', onChange: () => {}, label: 'Task sections', idPrefix: 'fixture-tab', panelId: 'fixture-panel' }));
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html.match(/tabindex="-1"/g)).toHaveLength(1);
    expect(html).toMatch(/id="fixture-tab-hierarchy"[^>]*aria-selected="true"[^>]*aria-controls="fixture-panel"[^>]*tabindex="0"/);
  });
});

describe('task form validation', () => {
  it.each([['todo', 0], ['in_progress', 99], ['blocked', 0], ['done', 100]] as const)('accepts valid %s progress %i', (status, value) => {
    expect(progressProblem(status, value)).toBeNull();
  });
  it.each([['todo', 1], ['done', 99], ['blocked', 100], ['in_progress', 100], ['blocked', -1], ['in_progress', 1.5], ['todo', Number.NaN]] as const)('rejects inconsistent %s progress %s', (status, value) => {
    expect(progressProblem(status, value)).toBeTypeOf('string');
  });
  it('explicit status changes keep Done at 100 and permit reopening at 99', () => {
    expect(progressForStatus('done', 45)).toBe(100);
    expect(progressForStatus('todo', 99)).toBe(0);
    expect(progressForStatus('in_progress', 100)).toBe(99);
    expect(progressForStatus('blocked', Number.NaN)).toBe(0);
  });
  it('validates title and description boundaries', () => {
    expect(taskDraftProblems(draft)).toEqual({});
    expect(taskDraftProblems({ ...draft, title: ' a ' })).toHaveProperty('title');
    expect(taskDraftProblems({ ...draft, title: 'a'.repeat(150), description: 'x'.repeat(4000) })).toEqual({});
    expect(taskDraftProblems({ ...draft, title: 'a'.repeat(151), description: 'x'.repeat(4001) })).toHaveProperty('description');
  });
  it('creates only metadata fields, with an explicit optional deadline', () => {
    expect(taskMetadata({ ...draft, title: '  Fixture task  ', description: ' Notes ' })).toEqual({ title: 'Fixture task', description: 'Notes', priority: 'normal', dueAt: null });
  });
  it('accepts API-valid Unicode code-point limits without requiring existing task text to be shortened', () => {
    const unicode = { ...draft, title: '📋'.repeat(150), description: '📋'.repeat(4000), priority: 'high' as const };
    expect(taskDraftProblems(unicode)).toEqual({});
    expect(taskMetadata(unicode)).toEqual({ title: unicode.title, description: unicode.description, priority: 'high', dueAt: null });
    expect(taskDraftProblems({ ...unicode, title: '📋'.repeat(151), description: '📋'.repeat(4001) })).toHaveProperty('title');
    expect(taskDraftProblems({ ...unicode, description: '📋'.repeat(4001) })).toHaveProperty('description');
  });
  it('normalizes NFC before applying the same character limits as the server', () => {
    const decomposed = { ...draft, title: 'e\u0301'.repeat(150), description: 'e\u0301'.repeat(4000) };
    expect(taskDraftProblems(decomposed)).toEqual({});
    expect(taskMetadata(decomposed).title).toBe('é'.repeat(150));
    expect(taskMetadata(decomposed).description).toBe('é'.repeat(4000));
    expect(taskDraftProblems({ ...draft, title: 'e\u0301' })).toHaveProperty('title');
  });
  it('normalizes line/control/direction characters consistently with task plain-text input', () => {
    const metadata = taskMetadata({ ...draft, title: '  Fixture\u0000\t task\u202E  ', description: '  Notes\r\nsecond\u0000 line\u2066  ' });
    expect(metadata.title).toBe('Fixture task');
    expect(metadata.description).toBe('Notes\nsecond line');
    expect(taskDraftProblems({ ...draft, title: ' '.repeat(601) + 'Task' })).toHaveProperty('title');
  });
  it('reports angle-bracket validation before sending a task or review', () => {
    expect(taskDraftProblems({ ...draft, title: '<Task>', description: '<Notes>' })).toHaveProperty('title');
    expect(taskDraftProblems({ ...draft, description: '<Notes>' })).toHaveProperty('description');
    expect(reviewProblem(3, '<Review>')).not.toBeNull();
  });
  it('uses normalized code-point limits for manual review comments', () => {
    expect(reviewProblem(3, '📋'.repeat(2000))).toBeNull();
    expect(reviewProblem(3, '📋'.repeat(2001))).not.toBeNull();
    expect(reviewProblem(3, 'e\u0301'.repeat(2000))).toBeNull();
    expect(reviewProblem(3, '\u0000\u202E ')).not.toBeNull();
    expect(reviewProblem(3, ' '.repeat(8001) + 'Review')).not.toBeNull();
  });
  it('rejects invalid calendar dates and converts a local time to its real ISO instant', () => {
    expect(localDueToIso('')).toBeNull();
    expect(localDueToIso('2026-02-30T10:15')).toBeUndefined();
    expect(localDueToIso('not-a-date')).toBeUndefined();
    expect(taskDraftProblems({ ...draft, dueLocal: '2026-13-01T10:15' })).toHaveProperty('dueAt');
    const local = new Date(2026, 11, 8, 10, 15);
    expect(localDueToIso(toLocalInput(local))).toBe(local.toISOString());
  });
  it('requires one deliberate integer rating and a bounded nonempty comment', () => {
    expect(reviewProblem(1, 'x')).toBeNull();
    expect(reviewProblem(5, 'x'.repeat(2000))).toBeNull();
    expect(reviewProblem(0, 'A comment')).not.toBeNull();
    expect(reviewProblem(4.5, 'A comment')).not.toBeNull();
    expect(reviewProblem(3, '   ')).not.toBeNull();
    expect(reviewProblem(3, 'x'.repeat(2001))).not.toBeNull();
  });
  it('does not label completed, undated or invalid-dated tasks overdue', () => {
    expect(taskIsOverdue(task({ dueAt: '2026-12-08T04:00:00.000Z' }), now)).toBe(true);
    expect(taskIsOverdue(task({ status: 'done', dueAt: '2026-12-08T04:00:00.000Z' }), now)).toBe(false);
    expect(taskIsOverdue(task(), now)).toBe(false);
    expect(taskIsOverdue(task({ dueAt: 'invalid-fixture' }), now)).toBe(false);
  });
});

describe('honest, bounded task presentation', () => {
  it('renders three explicit unassigned hierarchy cards', () => {
    const html = renderToStaticMarkup(createElement(HierarchyCards, { hierarchy }));
    expect(html).toContain('Team Lead'); expect(html).toContain('Manager'); expect(html).toContain('Higher Manager');
    expect(html.match(/>Unassigned</g)).toHaveLength(3);
    expect(html).not.toMatch(/<(input|select|button)\b/);
  });
  it('distinguishes inactive account access from offline presence and escapes names', () => {
    const html = renderToStaticMarkup(createElement(HierarchyCards, { hierarchy: { ...hierarchy, manager: person(2, { name: '<Fixture & Manager>', isActive: false }) } }));
    expect(html).toContain('&lt;Fixture &amp; Manager&gt;'); expect(html).toContain('Inactive');
    expect(html).not.toContain('Offline'); expect(html).not.toContain('<Fixture');
  });
  it('renders title and description as text and exposes progress and a named open action', () => {
    const html = renderToStaticMarkup(createElement(TaskCard, { task: task({ title: '<Fixture title>', description: '<script>fixture</script>', status: 'in_progress', progress: 35 }), now, open: () => {} }));
    expect(html).toContain('&lt;Fixture title&gt;'); expect(html).toContain('&lt;script&gt;fixture&lt;/script&gt;');
    expect(html).not.toContain('<script>'); expect(html).toContain('aria-valuenow="35"');
    expect(html).toContain('aria-label="Open task: &lt;Fixture title&gt;"');
  });
  it('uses Not reviewed for null ratings rather than a fabricated zero score', () => {
    expect(manualRatingLabel(null)).toBe('Not reviewed'); expect(manualRatingLabel(4.25)).toBe('4.3 / 5');
    const html = renderToStaticMarkup(createElement(TaskSummary, { summary }));
    expect(html).toContain('Average: Not reviewed'); expect(html).not.toContain('0.0 / 5');
  });
  it('reports only supplied performance counts and average manual ratings', () => {
    const html = renderToStaticMarkup(createElement(PerformanceCards, { employees: [{ ...summary, total: 3, done: 2, reviewed: 1, averageRating: 4, employee: person() }] }));
    expect(html).toContain('4.0 / 5'); expect(html).toContain('1 manually reviewed task');
    expect(html).not.toMatch(/productivity|rank|leaderboard/i);
  });
  it('does not invent dates when a timestamp is missing or invalid', () => {
    expect(renderToStaticMarkup(createElement(TaskTime, { value: null, empty: 'No due date' }))).toContain('No due date');
    const html = renderToStaticMarkup(createElement(TaskTime, { value: 'invalid-fixture' }));
    expect(html).toContain('Time unavailable'); expect(html).not.toContain('invalid-fixture');
  });
  it('renders only actor, target, action and timestamp from access history', () => {
    const event: TaskAccessEventDto & { unexpected: string } = { id: 3, createdAt: '2026-12-08T04:00:00.000Z', actorId: 1, actorName: '<Fixture Admin>', employeeId: 2, employeeName: '<Fixture Member>', action: 'hr.granted', unexpected: 'do-not-render-fixture' };
    const html = renderToStaticMarkup(createElement(TaskAccessEvents, { events: [event] }));
    expect(html).toContain('HR read-all access granted'); expect(html).toContain('&lt;Fixture Admin&gt;'); expect(html).toContain('&lt;Fixture Member&gt;');
    expect(html).toContain('<time'); expect(html).not.toContain('do-not-render-fixture'); expect(html).not.toMatch(/<(input|select|button)\b/);
  });
  it('offers an explicit refresh for a blocked write without claiming success', () => {
    const html = renderToStaticMarkup(createElement(TaskWriteNotice, { error: 'Conflict: refresh before editing.', needsRefresh: true, refresh: () => {} }));
    expect(html).toContain('role="alert"'); expect(html).toContain('Refresh current data'); expect(html).not.toContain('successfully');
  });
  it('does not invent another page when the server has no next cursor', () => {
    const html = renderToStaticMarkup(createElement(TaskPagination, { page: 1, nextCursor: null, previous: () => {}, next: () => {} }));
    expect(html).toBe('');
  });
});
