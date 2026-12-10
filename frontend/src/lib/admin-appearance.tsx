// Visual scope only. Server routes/context remain the sole authorization boundary.
import { createContext, useContext, type ReactNode } from 'react';
import type { Role } from '../types.ts';

export function hasAdminDashboardAppearance(role: Role | null | undefined, active: boolean, phase: string, pathname: string): boolean {
  const page = pathname.replace(/\/+$/, '');
  return phase === 'ready' && active && role === 'admin' && (page === '/admin' || page === '/tasks');
}

/** Dashboard branding must not hide that public shared-demo accounts are in use. */
export function workspaceAppearanceLabel(adminAppearance: boolean, demoMode: boolean): string {
  if (adminAppearance) return demoMode ? 'Admin · demo workspace' : 'Administrator workspace';
  return demoMode ? 'TeamTalk · demo workspace' : 'TeamTalk';
}

const AdminAppearance = createContext(false);
export function AdminAppearanceProvider({ active, children }: { active: boolean; children: ReactNode }) {
  return <AdminAppearance.Provider value={active}>{children}</AdminAppearance.Provider>;
}
export const useAdminAppearance = (): boolean => useContext(AdminAppearance);
