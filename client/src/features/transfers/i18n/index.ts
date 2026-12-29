import { defineMessages } from '@shared/i18n';
import en from './en';
import ptBR from './pt-BR';

export const t = defineMessages('transfers', en, { 'pt-BR': ptBR }, {
  sameAsEnglish: ['review.side', 'identity.pairAccounts', 'popover.candidate'],
});
