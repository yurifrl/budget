import { defineMessages } from '@shared/i18n';

import en from './en';
import ptBR from './pt-BR';

export const t = defineMessages('categorize', en, { 'pt-BR': ptBR }, {
  // Format-only messages and the CNPJ acronym: identical by design.
  sameAsEnglish: [
    'source.jev',
    'source.auto',
    'bundle.dateRange',
    'toast.filed',
    'merchant.cnpj',
    'header.thresholdValue',
    'chip.label',
    'chip.percent',
    // Format-only: the tab count, a date range and the two accounts of an assignment.
    'transferPayee.count',
    'transferPayee.loading',
    'none.count',
    'transferPayee.dates',
    'assigned.accounts',
  ],
});
