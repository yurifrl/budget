import { defineMessages } from '@shared/i18n';
import en from './en';
import ptBR from './pt-BR';

export const t = defineMessages('domain', en, { 'pt-BR': ptBR }, {
  sameAsEnglish: ['fieldRule.example.document', 'fieldRule.example.branch', 'fieldRule.example.accountNumber', 'fieldRule.part.value'],
});
