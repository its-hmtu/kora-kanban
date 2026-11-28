import { describe, expect, it } from 'vitest';
import { redactUrl } from './redact-url';

describe('redactUrl', () => {
  it('masks the invitation token segment and keeps the rest', () => {
    expect(redactUrl('/api/v1/invitations/abc_DEF-123')).toBe('/api/v1/invitations/[REDACTED]');
    expect(redactUrl('/api/v1/invitations/abc/accept?x=1')).toBe(
      '/api/v1/invitations/[REDACTED]/accept?x=1',
    );
  });

  it('leaves workspace invitation management URLs and other paths alone', () => {
    const id = '01a22085-487b-705a-968e-c249cd253b28';
    expect(redactUrl(`/api/v1/workspaces/${id}/invitations`)).toBe(
      `/api/v1/workspaces/${id}/invitations`,
    );
    expect(redactUrl(`/api/v1/workspaces/${id}/invitations/${id}`)).toBe(
      `/api/v1/workspaces/${id}/invitations/${id}`,
    );
    expect(redactUrl('/api/v1/me')).toBe('/api/v1/me');
  });
});
