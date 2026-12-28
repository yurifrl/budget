import { defineMessages } from '@shared/i18n';
import en from './en';
import ptBR from './pt-BR';

export const t = defineMessages('accounts', en, { 'pt-BR': ptBR }, {
  sameAsEnglish: ['register.colCleared', 'sync.bankStatus', 'sync.bankResult'],
});
