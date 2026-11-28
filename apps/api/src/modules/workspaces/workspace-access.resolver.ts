import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  ResourceAccessRegistry,
  type ResourceAccess,
} from '../../common/access/resource-access.registry';
import { PrismaService } from '../../infra/prisma/prisma.service';

/**
 * Resolves the `workspace` resource: the caller's membership role, or `null` (→ 404) when the
 * workspace does not exist or the caller is not a member.
 */
@Injectable()
export class WorkspaceAccessResolver implements OnModuleInit {
  constructor(
    private readonly registry: ResourceAccessRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    this.registry.register('workspace', (id, userId) => this.resolve(id, userId));
  }

  async resolve(workspaceId: string, userId: string): Promise<ResourceAccess | null> {
    const member = await this.prisma.client.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { role: true },
    });
    return member ? { workspaceRole: member.role } : null;
  }
}
