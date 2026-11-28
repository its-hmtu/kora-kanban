import { describe, expect, it } from 'vitest';
import { redactUrl } from './redact-url';

describe('redactUrl', () => {
  it('masks the invitation token segment and keeps the rest', () => {
    expect(redactUrl('/api/v1/invitations/abc_DEF-123')).toBe('/api/v1/invitations/[REDACTED]');
    expect(redactUrl('/api/v1/invitations/abc/accept?x=1')).toBe(
      '/api/v1/invitations/[REDACTED]/accept?x=1',
    );
  });

  it('matches path segments case-insensitively (Express routing is case-insensitive)', () => {
    expect(redactUrl('/api/v1/Invitations/abc/ACCEPT')).toBe(
      '/api/v1/Invitations/[REDACTED]/ACCEPT',
    );
    expect(redactUrl('/API/V1/INVITATIONS/abc')).toBe('/API/V1/INVITATIONS/[REDACTED]');
    const id = '01a22085-487b-705a-968e-c249cd253b28';
    expect(redactUrl(`/api/v1/Workspaces/${id}/Invitations/${id}`)).toBe(
      `/api/v1/Workspaces/${id}/Invitations/${id}`,
    );
  });

  it('masks the token of the web invite page (a Referer), absolute or relative', () => {
    expect(redactUrl('http://localhost:5173/invite/abc_DEF-123')).toBe(
      'http://localhost:5173/invite/[REDACTED]',
    );
    expect(redactUrl('https://kora.example/Invite/abc?next=%2F#x')).toBe(
      'https://kora.example/Invite/[REDACTED]?next=%2F#x',
    );
    expect(redactUrl('/invite/abc')).toBe('/invite/[REDACTED]');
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
