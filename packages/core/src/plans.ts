export const plans = {
  free: { label: 'Free', price: 0, imports: 0, ocr: 0, connections: 1, members: 1, ai: 10, storage: 0 },
  standard: { label: 'Standard', price: 299, imports: 50, ocr: 100, connections: 3, members: 5, ai: 200, storage: 2 },
  premium: { label: 'Premium', price: 999, imports: 250, ocr: 500, connections: 10, members: 25, ai: 1000, storage: 20 },
} as const;
export type Plan = keyof typeof plans;
export type Meter = 'imports' | 'ocr' | 'ai';
export const roles = {
  owner: ['manage', 'billing', 'members', 'connections', 'write', 'approve', 'read', 'audit'],
  admin: ['manage', 'members', 'connections', 'write', 'approve', 'read', 'audit'],
  reviewer: ['write', 'approve', 'read'],
  member: ['write', 'read'],
  viewer: ['read'],
} as const;
export type Role = keyof typeof roles;
export type Permission = (typeof roles.owner)[number];
export const can = (role: Role, permission: Permission) => (roles[role] as readonly Permission[]).includes(permission);
