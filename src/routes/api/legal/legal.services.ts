import { acceptLegalDocuments, getAcceptanceStatus } from './services/legalAcceptances.service.js';
import {
  addLegalDocumentLocale,
  getCurrentLegalDocuments,
  getLegalDocument,
  listLegalDocuments,
  publishLegalDocument,
} from './services/legalDocuments.service.js';

export const legalServices = {
  getCurrentLegalDocuments,
  getLegalDocument,
  publishLegalDocument,
  addLegalDocumentLocale,
  listLegalDocuments,
  getAcceptanceStatus,
  acceptLegalDocuments,
};
