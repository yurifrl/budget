import { defineMessages } from '@shared/i18n';

import en from './en';
import ptBR from './pt-BR';

export const t = defineMessages('categorize', en, { 'pt-BR': ptBR }, {
  // Format-only messages and the CNPJ acronym: identical by design.
  sameAsEnglish: [
    'bundle.dateRange',
    'toast.filed',
    'merchant.cnpj',
    'header.thresholdValue',
    'chip.label',
    'chip.percent',
    'one.keys.enterKey',
    'one.noMemo',
    'one.rowA11y',
    // Format-only: a pair arrow, a percent and "{payee} · {amount}".
    'transfer.pair',
    'transfer.percent',
    'transfer.subject',
    // Format-only: a date range and the two accounts of an assignment.
    'source.dates',
    'assigned.accounts',
  ],
});
