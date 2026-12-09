// Task-module contract only. HR access and reporting assignments do not change workspace roles.
import type { UserDto } from './api-types.ts';

export type TaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done';
export type TaskPriority = 'low' | 'normal' | 'high';
export type TaskScope = 'mine' | 'team' | 'all';
export type TaskPersonDto = Pick<UserDto, 'id' | 'name' | 'handle' | 'title' | 'avatarColor' | 'isActive' | 'isDemo'>;

export type ReportingHierarchyDto = {
  employee: TaskPersonDto;
  teamLead: TaskPersonDto | null;
  manager: TaskPersonDto | null;
  higherManager: TaskPersonDto | null;
  hrAccess: boolean;
  revision: number;
  updatedAt: string | null;
};
export type TaskContextResponse = {
  access: { isAdmin: boolean; isHr: boolean; scopes: TaskScope[]; canAssign: boolean };
  hierarchy: ReportingHierarchyDto;
  /** People whose tasks this actor may read; used only for scoped filtering. */
  people: TaskPersonDto[];
  /** Active employees this actor may assign a new task to. */
  assignable: TaskPersonDto[];
  demoMode: boolean;
  notice: string;
};
export type TaskEvaluationDto = {
  id: number;
  reviewer: TaskPersonDto | null;
  rating: number;
  comment: string;
  createdAt: string;
};
export type WorkTaskDto = {
  id: number;
  title: string;
  description: string;
  assignee: TaskPersonDto;
  assignedBy: TaskPersonDto | null;
  status: TaskStatus;
  priority: TaskPriority;
  progress: number;
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  revision: number;
  evaluation: TaskEvaluationDto | null;
  permissions: { canEdit: boolean; canProgress: boolean; canEvaluate: boolean };
};
export type TaskSummaryDto = {
  total: number; todo: number; inProgress: number; blocked: number; done: number; overdue: number;
  reviewed: number; averageRating: number | null;
};
export type WorkTasksResponse = { tasks: WorkTaskDto[]; total: number; nextCursor: number | null; summary: TaskSummaryDto };
export type WorkTaskResponse = { task: WorkTaskDto };
export type TaskEmployeePerformanceDto = TaskSummaryDto & { employee: TaskPersonDto };
export type TaskPerformanceResponse = { employees: TaskEmployeePerformanceDto[]; total: number; nextCursor: number | null };
export type TaskDirectoryResponse = { employees: ReportingHierarchyDto[] };
export type TaskHierarchyResponse = { hierarchy: ReportingHierarchyDto };
export type TaskAccessEventDto = {
  id: number; createdAt: string; actorId: number | null; actorName: string;
  employeeId: number | null; employeeName: string;
  action: 'hierarchy.changed' | 'hr.granted' | 'hr.revoked';
};
export type TaskAccessHistoryResponse = { events: TaskAccessEventDto[]; nextCursor: number | null };

export type CreateWorkTaskRequest = { assigneeId: number; title: string; description?: string; priority?: TaskPriority; dueAt?: string | null };
/** Assignment is fixed for this first version; it cannot transfer an employee's review to someone else. */
export type UpdateWorkTaskRequest = { expectedRevision: number; title?: string; description?: string; priority?: TaskPriority; dueAt?: string | null };
export type UpdateTaskProgressRequest = { expectedRevision: number; status: TaskStatus; progress: number };
/** One final manual review per completed task; no automatic employee rating or ranking. */
export type EvaluateWorkTaskRequest = { expectedRevision: number; rating: number; comment: string };
export type UpdateTaskHierarchyRequest = {
  expectedRevision: number; teamLeadId: number | null; managerId: number | null;
  higherManagerId: number | null; hrAccess: boolean;
};
