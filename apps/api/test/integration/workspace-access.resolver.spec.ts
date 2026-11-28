import { randomUUID } from 'node:crypto';
import { Controller, Get } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { hasWorkspacePermission, type WorkspaceRole } from '@kora/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RequirePermission } from '../../src/common/decorators/require-permission.decorator';
import { ResourceAccessRegistry } from '../../src/common/access/resource-access.registry';
import { addMember, createUser, createWorkspace } from '../setup/factories';
import { agentFor, closeHarness, createTestApp, resetDb } from '../setup/test-app';

@Controller('t-ws')
class WorkspaceProbeController {
  @RequirePermission('workspace.view', { resource: 'workspace', param: 'wid' })
  @Get(':wid/view')
  view() {
    return { ok: true };
  }

  @RequirePermission('workspace.delete', { resource: 'workspace', param: 'wid' })
  @Get(':wid/delete')
  del() {
    return { ok: true };
  }
}

describe('WorkspaceAccessResolver (via the permission guard)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp({ controllers: [WorkspaceProbeController] });
  });
  beforeEach(resetDb);
  afterAll(closeHarness);

  it('registers the workspace resource and returns the member role', async () => {
    const user = await createUser();
    const ws = await createWorkspace();
    await addMember(ws.id, user.id, 'ADMIN');
    const access = await app.get(ResourceAccessRegistry).resolve('workspace', ws.id, user.id);
    expect(access).toEqual({ workspaceRole: 'ADMIN' });
  });

  it.each(['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] as WorkspaceRole[])(
    'a %s member is allowed exactly what the matrix grants',
    async (role) => {
      const user = await createUser();
      const ws = await createWorkspace();
      await addMember(ws.id, user.id, role);
      const agent = await agentFor(user);
      const view = await agent.get(`/api/v1/t-ws/${ws.id}/view`);
      expect(view.status).toBe(200);
      const del = await agent.get(`/api/v1/t-ws/${ws.id}/delete`);
      expect(del.status).toBe(hasWorkspacePermission(role, 'workspace.delete') ? 200 : 403);
    },
  );

  it('answers 404 for a non-member and for a missing workspace', async () => {
    const user = await createUser();
    const ws = await createWorkspace();
    const agent = await agentFor(user);
    expect((await agent.get(`/api/v1/t-ws/${ws.id}/view`)).status).toBe(404);
    expect((await agent.get(`/api/v1/t-ws/${randomUUID()}/view`)).status).toBe(404);
    expect(await app.get(ResourceAccessRegistry).resolve('workspace', ws.id, user.id)).toBeNull();
  });
});
