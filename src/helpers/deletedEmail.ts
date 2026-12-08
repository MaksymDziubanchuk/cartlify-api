import { siteDomain } from '@helpers/siteDomain.js';

// the address a deleted account gets: on the domain of the site, so a mail that still goes to it
// never leaves for a domain of someone else; nothing of the old address stays in it (a person who
// writes after the deletion is found by an order)
export function deletedEmailOf(userId: number, domain: string): string {
  return `deleted+${userId}@${domain}`;
}

// whether an address has the shape of the one a deleted account gets. Nobody may take such an address
// ahead: the deletion of that account would find its address taken and could not be done
export function isDeletedEmail(email: string): boolean {
  if (!siteDomain) return false;

  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 0) return false;

  return address.slice(at + 1) === siteDomain && /^deleted\+[0-9]+$/.test(address.slice(0, at));
}
