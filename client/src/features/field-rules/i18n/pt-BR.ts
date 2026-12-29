import type { Translation } from '@shared/i18n';
import type en from './en';

const m: Translation<typeof en> = {
  'editor.field': 'O que comparar',
  'editor.value': 'Valor',
  'editor.pick': 'Escolher',
  'editor.add': 'E também…',
  'editor.remove': 'Remover esta condição',
  'editor.hidden': 'Use * para um dígito que o banco esconde.',

  'preview.loading': 'Procurando linhas que correspondem…',
  'preview.failed': 'Não foi possível procurar as linhas.',
  'preview.none': 'Nenhuma linha guardada corresponde. A regra vai esperar as novas.',
  'preview.count': { one: '{count} linha guardada corresponde', other: '{count} linhas guardadas correspondem' },
  'preview.newest': 'As {count} mais recentes:',
  'preview.payee': 'hoje {name}',
  'preview.others': 'Outra regra com peso maior ainda pode ficar com algumas delas.',
};
export default m;
