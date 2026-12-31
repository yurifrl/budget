/** duplicates feature: English source catalog (budget-ylp1). */
export default {
  'tab': 'Possible duplicates',
  'lead': 'Same account, same amount, up to 7 days apart.',
  'loading': 'Looking for possible duplicates…',
  'failed': 'Could not read the possible duplicates.',
  'retry': 'Try again',
  'done': 'All caught up',
  'empty': 'No possible duplicates.',

  'source.byHand': 'Entered by hand',
  'source.byApp': 'Created by the app',
  'source.fromBank': 'From the bank',
  'field.date': 'Date',
  'field.payee': 'Payee',
  'field.none': 'No payee',

  'keep.one': 'Keep this one',
  'keep.pair': 'Keep these',
  'keep.oneEffect': 'Keeping it deletes the other row. The transfer with {account} stays.',
  'keep.oneEffectWaits': 'Keeping this one deletes the other row. This one then waits for the other side in {account}.',
  'keep.losesCategory': 'The category {category} is removed.',
  'keep.losesMemo': 'The memo of the other row is removed.',
  'keep.pairEffect': 'Keeping them deletes the two rows entered by hand.',
  'keep.pairLosesCategory': 'The category {category} of the row entered by hand is removed.',
  'keep.pairLosesMemo': 'The memo of the rows entered by hand is removed.',
  'notSame': 'Not the same',

  'toast.kept': 'Kept the row from the bank',
  'toast.keptPair': 'Kept the rows from the bank',
  'toast.dismissed': 'Marked as not the same',
  'toast.undone': 'Undone',

  'undo.changed': 'Not undone: one of the rows changed since.',

  'error.answer': 'Could not save your answer.',
  'error.undo': 'Could not undo it.',
} as const;
