export default {
  // Bank link hints and label (accountEdit.logic.ts)
  'link.unavailable': 'Bank account list unavailable — Sync now to refresh.',
  'link.stale': 'This link no longer matches a bank account — change the link to pick a new one.',
  'link.connectedTo': 'Connected to {institution}',
  'link.bankFallback': 'bank',

  // Delete Account confirm
  'delete.title': 'Delete Account',
  'delete.body':
    "Permanently delete <b>{accountName}</b> and every transaction it ever held? The account's balance will be removed from your plan. This cannot be undone.",
  'delete.deleting': 'Deleting…',

  // Close Account confirm
  'close.title': 'Close Account',
  'close.plain': 'Are you sure you want to close this account?',
  'close.confirm': 'Close',
  'close.adjustBody':
    'Before you can close this account, the balance will have to be zeroed out. An adjustment transaction will be created for <b>{amount}</b>.',
  'close.leavesPlan':
    'The money in this account will be removed from your plan. If you would like to keep it in your plan, you can transfer it to another account before closing this one.',
  'close.adjustConfirm': 'Adjust Balance & Close',

  // Bank connection section
  'connection.following': 'FOLLOWING',
  'connection.syncNow': 'Sync now',
  'connection.syncing': 'Syncing…',
  'connection.reconnect': 'Reconnect',
  'connection.manage': 'Manage on bank page',
  'connection.changeLink': 'Change link',
  'connection.unlink': 'Unlink',
  'connection.notLinked': 'Not linked to a bank. Connect one to import transactions and update the balance automatically.',
  'connection.chooseAccount': 'Choose bank account',
  'connection.connectNew': 'Connect a new bank',

  // Bank details section
  'identity.hint': 'Used to recognize transfers between your accounts.',
  'identity.holderName': 'Account holder',
  'identity.holderNamePlaceholder': 'Person or company name',
  'identity.document': 'CPF or CNPJ',
  'identity.bank': 'Bank',
  'identity.bankPlaceholder': 'Search by name or code',
  'identity.branch': 'Branch',
  'identity.accountNumber': 'Account number',
  'identity.ispb': 'ISPB {ispb}',
  'identity.fromBank': 'From the bank',
  'identity.fromYou': 'Typed by you',
  'identity.correcting': 'Replaces what the bank sent',
  'identity.removed': 'Removed by you',
  'identity.releasing': 'The bank fills this on the next sync',
  'identity.useBank': "Use the bank's value",
  'identity.useBankFor': "{field}: use the bank's value",
  'identity.checkDigitsError': 'One of the digits is wrong. Check the number.',
  'identity.documentError': 'A CPF has 11 digits and a CNPJ has 14.',
  'identity.bankError': 'Pick a bank from the list or type its 3-digit code.',
  'identity.branchError': 'Type the 4 digits of the branch.',
  'identity.accountNumberError': 'Type only the account number, like 12345-6.',
  'identity.invalid': 'Check the bank details marked in red.',
  'identity.loadFailed': 'Could not load the bank details',

  // Fallbacks for failed requests
  'error.identity': 'Could not save the bank details',
  'error.sync': 'Could not sync the bank connection',
  'error.update': 'Could not update the account',
  'error.close': 'Could not close the account',
  'error.delete': 'Could not delete the account',
} as const;
