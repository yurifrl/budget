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
  'preview.others': 'Uma regra com peso maior, ou mais específica, ainda pode ficar com algumas delas.',
  'preview.takes': 'Esta regra tiraria linhas de outros favorecidos',
  'preview.takesFrom': { one: '{count} linha que hoje uma regra dá para “{name}”', other: '{count} linhas que hoje uma regra dá para “{name}”' },
  'preview.takesOthers': { one: 'mais {count} linha, de outro favorecido', other: 'mais {count} linhas, de outros favorecidos' },
  'preview.takesHint': 'Se elas devem continuar lá, acrescente uma condição aqui ou dê um peso maior àquela regra.',
};
export default m;
