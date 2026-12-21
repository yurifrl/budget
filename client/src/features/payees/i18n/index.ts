import { defineMessages } from '@shared/i18n';
import en from './en';
import ptBR from './pt-BR';

export const t = defineMessages('payees', en, { 'pt-BR': ptBR }, {
  sameAsEnglish: [
    'apply.undone.partial',
    'rule.metadataPlaceholder',
    'merge.preview',
    'history.row',
    'history.names',
  ],
});
