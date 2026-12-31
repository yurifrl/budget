import { describe, expect, test } from 'bun:test';

import { defaultGroup, groupChoices, groupIdForNewCategory, isPickableCategory, pickableCategories } from './pickable';

const groups = [
  { id: 'g1' },
  { id: 'g2', isCreditCardPayments: true },
  { id: 'g3', internal: true },
];

describe('pickable categories', () => {
  const cats = [
    { id: 'a', groupId: 'g1' },
    { id: 'b', groupId: 'g2' },
    { id: 'c', groupId: 'g3' },
    { id: 'd', groupId: 'g1', internal: true },
    { id: 'e', groupId: 'g1' },
  ];

  test('credit card payment categories and internal ones are not offered', () => {
    expect(pickableCategories(cats, groups).map((c) => c.id)).toEqual(['a', 'e']);
  });

  test('a new category goes to the first of the person\'s own groups, or nowhere', () => {
    expect(defaultGroup([groups[1]!, groups[2]!, groups[0]!, { id: 'g4' }])?.id).toBe('g1');
    expect(defaultGroup([groups[1]!, groups[2]!])).toBeUndefined();
  });

  /** A server holding `list`; records what it is asked. */
  const serverWith = (list: { id: string; isCreditCardPayments?: boolean }[]) => {
    const calls: string[] = [];
    return {
      calls,
      listGroups: async () => {
        calls.push('list');
        return [...list];
      },
      createGroup: async (name: string) => {
        calls.push(`create ${name}`);
        const made = { id: 'made' };
        list.push(made);
        return made;
      },
    };
  };

  test('a new category uses the group at hand without asking the server', async () => {
    const server = serverWith([]);
    expect(await groupIdForNewCategory([groups[1]!, groups[0]!], server)).toBe('g1');
    expect(server.calls).toEqual([]);
  });

  test('with only Credit Card Payments, the default group is created once and used again', async () => {
    const onlyCards = [groups[1]!];
    const server = serverWith([...onlyCards]);
    expect(await groupIdForNewCategory(onlyCards, server)).toBe('made');
    // The caller's list may still be the old one.
    expect(await groupIdForNewCategory(onlyCards, server)).toBe('made');
    expect(server.calls).toEqual(['list', 'create Geral', 'list']);
  });

  test('a list that has not loaded creates nothing when the server has a group', async () => {
    const server = serverWith([groups[1]!, { id: 'g9' }]);
    expect(await groupIdForNewCategory([], server)).toBe('g9');
    expect(server.calls).toEqual(['list']);
  });

  test('a failure reaches the caller, which shows it', async () => {
    const offline = () => Promise.reject(new Error('offline'));
    await expect(groupIdForNewCategory([], { listGroups: offline, createGroup: offline })).rejects.toThrow('offline');
  });

  test('the group to choose: the person\'s own ones, or the default group while there is none', () => {
    const named = groups.map((g) => ({ ...g, name: `name ${g.id}` }));
    expect(groupChoices([...named, { id: 'g4', name: 'name g4' }])).toEqual([
      { id: 'g1', name: 'name g1' },
      { id: 'g4', name: 'name g4' },
    ]);
    expect(groupChoices(named.slice(1))).toEqual([{ id: '', name: 'Geral' }]);
  });

  test('a category of an unknown group is offered', () => {
    expect(isPickableCategory({ groupId: 'nope' }, groups)).toBe(true);
  });
});
