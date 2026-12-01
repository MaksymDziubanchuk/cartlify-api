import {
  AUDIT_EVENTS,
  CONSENT_EVENTS,
  ACCOUNT_EVENTS,
  MONEY_LOG_EVENTS,
  PRICE_LOG_EVENTS,
  RETURN_LOG_EVENTS,
  STOCK_LOG_EVENTS,
  SYSTEM_EVENTS,
} from '@config/journalEvents.js';

import type { GetAdminLogEventsResponseDto } from 'types/dto/admin.dto.js';

// the events every journal writes (GET /api/admin/log-events): what the checkboxes of a page of a
// journal list. The line of a time before the events has legacy.unknown in each (the stock log, the
// money log, the system log and the journal of the statements have no such line: they began with
// their events)
export function getLogEvents(): GetAdminLogEventsResponseDto {
  return {
    auditLog: [...AUDIT_EVENTS],
    priceLog: [...PRICE_LOG_EVENTS],
    accountLog: [...ACCOUNT_EVENTS],
    consentLog: [...CONSENT_EVENTS],
    stockLog: [...STOCK_LOG_EVENTS],
    moneyLog: [...MONEY_LOG_EVENTS],
    systemLog: [...SYSTEM_EVENTS],
    returnLog: [...RETURN_LOG_EVENTS],
  };
}
