import { randomUUID } from 'node:crypto';
import type { WorkspaceRole } from '@kora/shared';
import type { Prisma } from '../../src/generated/prisma/client';
import { getPrisma } from './test-app';

/** Creates a verified user with a unique realistic email. Extend with other entities per story. */
export async function createUser(overrides: Partial<Prisma.UserUncheckedCreateInput> = {}) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const data: Prisma.UserUncheckedCreateInput = {
    email: `user.${tag}@example.com`,
    name: `Test User ${tag}`,
    emailVerifiedAt: new Date(),
    ...overrides,
  };
  return prisma.client.user.create({ data });
}

/** Creates a workspace with a unique slug. `createdById` defaults to a fresh user (not made a member). */
export async function createWorkspace(
  overrides: Partial<Prisma.WorkspaceUncheckedCreateInput> = {},
) {
  const prisma = await getPrisma();
  const tag = randomUUID().slice(0, 8);
  const createdById = overrides.createdById ?? (await createUser()).id;
  return prisma.client.workspace.create({
    data: { name: `Workspace ${tag}`, slug: `ws-${tag}`, ...overrides, createdById },
  });
}

/** Adds a user to a workspace with the given role. */
export async function addMember(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole = 'MEMBER',
) {
  const prisma = await getPrisma();
  return prisma.client.workspaceMember.create({ data: { workspaceId, userId, role } });
}
