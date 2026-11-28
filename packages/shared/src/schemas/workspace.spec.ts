import { describe, expect, it } from 'vitest';
import {
  createInvitationSchema,
  createWorkspaceSchema,
  deleteWorkspaceSchema,
  updateMemberRoleSchema,
  updateWorkspaceSchema,
} from './workspace';

describe('createWorkspaceSchema', () => {
  it('trims and enforces name 1..80', () => {
    expect(createWorkspaceSchema.parse({ name: '  Acme  ' })).toEqual({ name: 'Acme' });
    expect(createWorkspaceSchema.safeParse({ name: '' }).success).toBe(false);
    expect(createWorkspaceSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(createWorkspaceSchema.safeParse({ name: 'n'.repeat(80) }).success).toBe(true);
    expect(createWorkspaceSchema.safeParse({ name: 'n'.repeat(81) }).success).toBe(false);
  });
});

describe('updateWorkspaceSchema', () => {
  it('requires a valid name and rejects unknown keys', () => {
    expect(updateWorkspaceSchema.parse({ name: 'New' })).toEqual({ name: 'New' });
    expect(updateWorkspaceSchema.safeParse({}).success).toBe(false);
    expect(updateWorkspaceSchema.safeParse({ name: 'x'.repeat(81) }).success).toBe(false);
    expect(updateWorkspaceSchema.safeParse({ name: 'ok', slug: 'x' }).success).toBe(false);
  });
});

describe('deleteWorkspaceSchema', () => {
  it('requires a confirm string', () => {
    expect(deleteWorkspaceSchema.parse({ confirm: 'Acme' })).toEqual({ confirm: 'Acme' });
    expect(deleteWorkspaceSchema.safeParse({}).success).toBe(false);
    expect(deleteWorkspaceSchema.safeParse({ confirm: 1 }).success).toBe(false);
  });
});

describe('updateMemberRoleSchema', () => {
  it('accepts every workspace role and rejects others', () => {
    for (const role of ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER']) {
      expect(updateMemberRoleSchema.safeParse({ role }).success).toBe(true);
    }
    expect(updateMemberRoleSchema.safeParse({ role: 'GUEST' }).success).toBe(false);
    expect(updateMemberRoleSchema.safeParse({}).success).toBe(false);
  });
});

describe('createInvitationSchema', () => {
  it('accepts ADMIN/MEMBER/VIEWER, with or without email (link invite)', () => {
    for (const role of ['ADMIN', 'MEMBER', 'VIEWER']) {
      expect(createInvitationSchema.safeParse({ role }).success).toBe(true);
    }
    expect(createInvitationSchema.parse({ email: 'A@Example.com', role: 'MEMBER' })).toEqual({
      email: 'a@example.com',
      role: 'MEMBER',
    });
  });
  it('rejects OWNER, a bad email and a reserved .invalid email', () => {
    expect(createInvitationSchema.safeParse({ role: 'OWNER' }).success).toBe(false);
    expect(createInvitationSchema.safeParse({ email: 'nope', role: 'MEMBER' }).success).toBe(false);
    expect(
      createInvitationSchema.safeParse({ email: 'x@deleted.invalid', role: 'MEMBER' }).success,
    ).toBe(false);
    expect(createInvitationSchema.safeParse({ email: 'a@example.com' }).success).toBe(false);
  });
});
