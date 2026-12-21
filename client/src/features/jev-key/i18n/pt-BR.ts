export default {
  // JevKeyScreen
  'screen.title': 'Chave da IA',
  'screen.help':
    'A IA é o modelo de decisão que sugere uma categoria para cada transação. Ela roda no OpenRouter, então precisa de uma chave do OpenRouter. A chave é guardada criptografada no servidor e nunca aparece de novo.',

  // Card: o campo (nenhuma chave salva ainda, ou trocando a chave)
  'card.field': 'Chave da IA',
  'card.save': 'Salvar chave',
  'card.checking': 'Conferindo com a IA…',

  // Card: uma chave do servidor está em uso
  'card.serverKey': 'Chave do servidor em uso',
  'card.serverKeyBody':
    'Este servidor tem uma chave da IA e a sua conta pode usá-la. Salve a sua própria chave para usar a sua no lugar dela.',

  // Card: o estado salvo
  'card.savedSection': 'CHAVE SALVA',
  'card.ending': 'termina em ••••{last4}',
  'card.savedAt': 'salva em {date}',
  'card.test': 'Testar chave',
  'card.testing': 'Testando…',
  'card.tested': 'A IA aceitou esta chave.',
  'card.replace': 'Trocar chave',
  'card.removeConfirm': 'Remover a chave da IA salva? As execuções do Categorizar param até você salvar uma chave de novo.',

  // Errors
  'error.required': 'Digite uma chave da IA.',
  'error.rejected': 'A IA recusou esta chave. Confira no OpenRouter e salve de novo.',
  'error.unavailable': 'A IA não está disponível agora. Tente mais tarde.',
  'error.noCredits': 'A conta do OpenRouter desta chave está sem créditos. Adicione créditos ou use outra chave.',
  'error.unreadable': 'Sua chave salva não pode ser lida neste servidor. Salve de novo.',
  'error.removeFailed': 'Não foi possível remover a chave.',
  'error.noEncryption': 'Este servidor não consegue guardar chaves agora. Fale com quem o administra.',
  'error.codeMissing': 'Salve uma chave da IA primeiro.',
  'error.saveFailed': 'Não foi possível salvar a chave.',
  'error.testFailed': 'Não foi possível testar a chave.',
  'error.loadFailed': 'Não foi possível ler sua chave da IA.',

  // useJevKey
  'hook.saved': 'Chave salva. A IA aceitou.',
  'hook.removed': 'Chave removida. As execuções do Categorizar precisam de uma chave de novo.',
} as const;
