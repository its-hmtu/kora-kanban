import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { uuid } from '@kora/shared';
import type { Request } from 'express';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';

/** contracts/rest-api.md "Mutations": optional idempotency key for offline replay. */
export const CLIENT_MUTATION_ID_HEADER = 'x-client-mutation-id';

const clientMutationIdHeader = uuid.optional().transform((value) => value ?? null);

const RawClientMutationId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): unknown =>
    ctx.switchToHttp().getRequest<Request>().headers[CLIENT_MUTATION_ID_HEADER],
);

/** The request's `X-Client-Mutation-Id` (a uuid) or `null` when absent; malformed → 422. */
export const ClientMutationId = (): ParameterDecorator =>
  RawClientMutationId(new ZodValidationPipe(clientMutationIdHeader));
