import { describe, expect, it } from 'vitest';
import { parseVisitLink, visitBlocked, visitDestination } from './visits';

const id = '01949746-d859-753b-a689-476e2758ea97';
const scheme = 'eigenvertex-recorder://';
const record = scheme + 'visit/record?';
const link = record + 'v=1&id=' + id;

describe('PyTune visit links', () => {
  it('only reads the id when opening', () => {
    expect(parseVisitLink(scheme + 'visit/open?v=1&id=' + id.toUpperCase() + '&title=Test'))
      .toEqual({ action: 'open', id });
  });

  it('decodes names and a cleaned title without forwarding unrelated fields', () => {
    expect(parseVisitLink(link + '&title=++Visite+%C2%B7%20%20%C3%89t%C3%A9+&with=Zo%C3%A9%2C+L%C3%A9o&piano=123&extra=x'))
      .toEqual({ action: 'record', id, title: 'Visite · Été', participants: ['Zoé', 'Léo'], piano: 123 });
  });

  it.each(['id=' + id, 'v=1', 'v=2&id=' + id, 'v=1&id=wrong', 'v=1&id=',
    'v=1&v=1&id=' + id, 'v=1&id=' + id + '&id=' + id])('rejects invalid required fields %s', query => {
    expect(parseVisitLink(record + query)).toBeNull();
  });

  it('ignores other routes, OAuth and oversized links', () => {
    for (const url of [scheme + 'oauth/callback?code=x', link.replace('record', 'delete'),
      link.replace('visit', 'other'), link.replace(scheme, 'https://'), link + '&x=' + 'x'.repeat(4096)]) {
      expect(parseVisitLink(url)).toBeNull();
    }
  });

  it.each(['', '&title=+&with=,,', '&piano=1.2', '&piano=-1', '&piano=0', '&piano=1e2',
    '&piano=9007199254740992', '&title=' + 'a'.repeat(121), '&with=' + 'a'.repeat(201)])(
    'ignores missing or invalid options %s', suffix => {
      expect(parseVisitLink(link + suffix)).toEqual({ action: 'record', id });
    });

  it('retains the other options and counts Unicode characters after cleaning the title', () => {
    const title = '🎹'.repeat(120);
    const name = 'é'.repeat(200);
    expect(parseVisitLink(link + '&piano=no&title=+' + encodeURIComponent(title) + '+&with=' + name))
      .toEqual({ action: 'record', id, title, participants: [name] });
  });

  it('protects recording from creation through finalization', () => {
    for (const state of ['creating_local_session', 'recording_offline', 'paused', 'stopping'] as const) {
      expect(visitBlocked(state)).toBe(true);
    }
    expect(visitBlocked('idle')).toBe(false);
    expect(visitBlocked('stopped_local')).toBe(false);
  });
});

describe('local visit lookup', () => {
  const request = parseVisitLink(link)!;
  const open = { action: 'open', id } as const;
  const metadata = { device_name: 'test', recorded_offline: true, external_visit: { source: 'pytune', id } } as const;

  it('prepares only the first time and reopens the most recent local match thereafter', () => {
    expect(visitDestination(request, [])).toEqual({ path: '/recorder/new', draft: request, localOnly: false });
    const sessions = [
      { local_session_id: 'other', metadata: { ...metadata, external_visit: undefined } },
      { local_session_id: 'latest', metadata },
      { local_session_id: 'early', metadata },
    ];
    const target = { path: '/recorder/session/latest', draft: null, localOnly: false };
    expect(visitDestination(request, sessions)).toEqual(target);
    expect(visitDestination(open, sessions)).toEqual(target);
  });

  it('shows only the local archive when the visit is missing', () => {
    expect(visitDestination(open, [])).toEqual({ path: '/recorder/offline', draft: null, localOnly: true });
  });
});
