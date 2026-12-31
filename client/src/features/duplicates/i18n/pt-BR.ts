/** duplicates feature: pt-BR catalog. */
import type { Translation } from '@shared/i18n';
import type en from './en';

const m: Translation<typeof en> = {
  'tab': 'Possíveis duplicadas',
  'lead': 'Mesma conta, mesmo valor, até 7 dias de diferença.',
  'loading': 'Procurando possíveis duplicadas…',
  'failed': 'Não foi possível ler as possíveis duplicadas.',
  'retry': 'Tentar de novo',
  'done': 'Tudo em dia',
  'empty': 'Nenhuma possível duplicada.',

  'source.byHand': 'Lançada à mão',
  'source.byApp': 'Criada pelo app',
  'source.fromBank': 'Veio do banco',
  'field.date': 'Data',
  'field.payee': 'Favorecido',
  'field.none': 'Sem favorecido',

  'keep.one': 'Manter esta',
  'keep.pair': 'Manter estas',
  'keep.oneEffect': 'Manter esta exclui a outra linha. A transferência com {account} continua.',
  'keep.oneEffectWaits': 'Manter esta exclui a outra linha. Esta fica aguardando o outro lado em {account}.',
  'keep.losesCategory': 'A categoria {category} é removida.',
  'keep.losesMemo': 'A observação da outra linha é removida.',
  'keep.pairEffect': 'Manter estas exclui as duas linhas lançadas à mão.',
  'keep.pairLosesCategory': 'A categoria {category} da linha lançada à mão é removida.',
  'keep.pairLosesMemo': 'A observação das linhas lançadas à mão é removida.',
  'notSame': 'Não são a mesma',

  'toast.kept': 'A linha do banco foi mantida',
  'toast.keptPair': 'As linhas do banco foram mantidas',
  'toast.dismissed': 'Marcadas como diferentes',
  'toast.undone': 'Desfeito',

  'undo.changed': 'Não foi desfeito: uma das linhas mudou depois.',

  'error.answer': 'Não foi possível salvar sua resposta.',
  'error.undo': 'Não foi possível desfazer.',
};
export default m;
