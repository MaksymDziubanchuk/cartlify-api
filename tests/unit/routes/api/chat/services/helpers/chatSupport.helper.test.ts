import { describe, expect, it } from '@jest/globals';

import { closeWarningMinutesOf } from '@routes/api/chat/services/helpers/chatSupport.helper.js';

// decisions 21-22 of the close of a chat: the warning before the system closes a chat the customer
// gives no answer in comes 5 minutes before from a wait of 15 minutes, 1 minute before from 2 to
// 14, and not at all at 1
describe('the warning before a chat of the support closes by itself', () => {
  it.each([
    [1440, 5],
    [15, 5],
    [14, 1],
    [2, 1],
    [1, 0],
  ])('comes for a wait of %i minutes %i minutes before', (wait, before) => {
    expect(closeWarningMinutesOf(wait)).toBe(before);
  });
});
