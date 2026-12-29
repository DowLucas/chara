import { matchPlaceholder } from '../placeholder-match';

const people = [
  { id: '1', name: 'Anna' },
  { id: '2', name: 'Bo Ek' },
];

describe('matchPlaceholder', () => {
  it('matches the full or first name, ignoring case', () => {
    expect(matchPlaceholder('anna Berg', people)).toBe('1');
    expect(matchPlaceholder('Bo Ek', people)).toBe('2');
  });

  it('does not guess when unsure', () => {
    expect(matchPlaceholder('Bo', people)).toBeUndefined();
    expect(matchPlaceholder('', people)).toBeUndefined();
    expect(
      matchPlaceholder('Anna Berg', [...people, { id: '3', name: 'Anna Berg' }]),
    ).toBeUndefined();
  });
});
