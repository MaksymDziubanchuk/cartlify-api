import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// what an admin sees of root in a journal, where root sees itself: the same lines with the same
// fields, the id and the role of the account (the admin knows which root to ask, root may be several),
// and in place of a value that tells who root is as a person, from where or with what (the email, the
// name, the address, the browser, the values of a change of its account), this word; a number among
// those values is 0. The shape of the answer stays

export const HIDDEN_TEXT = 'hidden';
export const HIDDEN_ID = 0;

export const hiddenText = (value: string | null): string | null =>
  value === null ? null : HIDDEN_TEXT;

// a value of a change of the account of root: its texts are hidden, its numbers 0, the rest keeps
// its form
export function hiddenValue(value: unknown): unknown {
  if (typeof value === 'string') return HIDDEN_TEXT;
  if (typeof value === 'number') return HIDDEN_ID;
  if (Array.isArray(value)) return value.map(hiddenValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, hiddenValue(part)]));
  }
  return value;
}

// the changes of a line about the account of root: each field is named, its values are hidden
export const hiddenChanges = (changes: unknown[]): unknown[] =>
  changes.map((change) =>
    change !== null && typeof change === 'object' && 'field' in change
      ? {
          ...change,
          old: hiddenValue((change as { old?: unknown }).old),
          new: hiddenValue((change as { new?: unknown }).new),
        }
      : hiddenValue(change),
  );

// the account of root as an admin sees it: its id and role, its person hidden
export const hiddenAccount = (id: number, name: string | null, email: string | null) => ({
  id: id as UserId,
  name: hiddenText(name),
  email: hiddenText(email),
  role: 'ROOT' as Role,
});

// who did a step of a report (a batch, a movement of the stock): its id and its role, for root too
export const actorOf = (id: number, role: Role) => ({ id: id as UserId, role });
