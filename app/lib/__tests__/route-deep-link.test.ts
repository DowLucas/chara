/**
 * A notification tap can carry `chara://<route>` for any server-less screen
 * (broadcasts: "go to Profile → Send feedback"). The classifier only passes
 * plain route paths, so a link can never smuggle a server into a
 * server-scoped route — those keep going through their own classifiers.
 */

import { classifyRouteDeepLink } from '../route-deep-link';

describe('classifyRouteDeepLink', () => {
  it('maps a plain route onto its href', () => {
    expect(classifyRouteDeepLink('chara://settings/feedback')).toEqual({
      kind: 'navigate',
      href: '/settings/feedback',
    });
  });

  it('accepts the dev scheme, any scheme casing and a trailing slash', () => {
    expect(classifyRouteDeepLink('charadev://settings/about')).toEqual({
      kind: 'navigate',
      href: '/settings/about',
    });
    expect(classifyRouteDeepLink('CHARA://settings/about/')).toEqual({
      kind: 'navigate',
      href: '/settings/about',
    });
  });

  it('keeps route groups', () => {
    expect(classifyRouteDeepLink('chara://(tabs)/you')).toEqual({
      kind: 'navigate',
      href: '/(tabs)/you',
    });
  });

  it.each([
    ['null', null],
    ['empty', ''],
    ['another scheme', 'https://chara.app/settings/feedback'],
    ['no path', 'chara://'],
    ['an encoded server segment', 'chara://expenses/https%3A%2F%2Fevil.example/1'],
    ['a raw server segment', 'chara://expenses/https://evil.example/1'],
    ['a dotted segment', 'chara://settings/../groups'],
    ['a query', 'chara://settings/feedback?server=https%3A%2F%2Fevil.example'],
    ['a fragment', 'chara://settings/feedback#x'],
  ])('ignores %s', (_name, url) => {
    expect(classifyRouteDeepLink(url)).toEqual({ kind: 'ignore' });
  });
});
