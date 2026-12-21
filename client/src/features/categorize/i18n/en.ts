export default {
  // CategorizeScreen
  'screen.title': 'Categorize',
  'view.bundles': 'Bundles',
  'view.oneByOne': 'One by one',
  'view.transfers': 'Transfers',
  'view.none': 'None',
  'view.label': 'Categorize views',
  // Tab empty states (Bundles with no bundle, None, Transfers and one account).
  'bundles.empty': 'No bundles at this threshold. The rest is in One by one and None.',
  'none.empty': 'Every transaction left has a suggestion.',
  'transfers.empty': 'No transfers to check.',

  // Header: threshold
  'header.threshold': 'CONFIDENCE THRESHOLD',
  'header.thresholdLabel': 'Confidence threshold',
  'header.thresholdValue': '{percent}%',
  'header.thresholdHint':
    'Suggestions below {percent}% are hidden for everyone in this budget. Those rows land in “No suggestion”.',
  'header.left': 'left to categorize',

  // Header subtitle: the queue size, AI's transfer answers and how many rows
  // already have a suggestion. Each number names its own noun, and the catalog
  // picks a plural branch from one `count` only, so each noun is its own message
  // and the subtitle joins them.
  'queue.subtitle': {
    one: '{count} uncategorized transaction · suggestions ready for {ready}',
    other: '{count} uncategorized transactions · suggestions ready for {ready}',
  },
  'queue.left': {
    one: '{count} uncategorized transaction',
    other: '{count} uncategorized transactions',
  },
  /** With transfers waiting (the Transfers tab's count): counted apart from the queue. */
  'queue.subtitleMixed': '{left} · {transfers} in Transfers · suggestions ready for {ready}',
  /** An empty category queue while the Transfers tab still has questions. */
  'queue.onlyTransfers': 'Nothing left to categorize. {transfers} in the Transfers tab.',
  // Bulk accept banner
  'bundles.acceptAllTitle': {
    one: '{count} transaction in {bundles} bundle is at {percent}% or above',
    other: '{count} transactions in {bundles} bundles are at {percent}% or above',
  },
  'bundles.acceptAllBody':
    'One click files them all. Transfer rows are not included: answer them in the Transfers tab. You can undo, and each one stays editable in the register.',
  'bundles.acceptAll': {
    one: 'Accept all above threshold ({count} transaction)',
    other: 'Accept all above threshold ({count} transactions)',
  },
  'bundles.sectionTitle': 'BUNDLES',
  'bundles.sectionHint': 'same payee + same top suggestion · sorted by number of transactions · click a row to open it',
  'bundles.showMore': {
    one: 'Show {count} more bundle ({transactions} transaction)',
    other: 'Show {count} more bundles ({transactions} transactions)',
  },
  'bundles.showLess': 'Show fewer bundles',

  // Bundle cards and their expanded rows
  'bundle.meta': { one: '{count} transaction · {range}', other: '{count} transactions · {range}' },
  'bundle.dateRange': '{first} – {last}',
  'bundle.accept': 'Accept bundle',
  'bundle.rowsLoading': 'Loading rows…',
  'bundle.rowsFailed': 'Could not load this bundle’s rows.',
  'bundle.loadMore': 'Show more rows',
  'bundle.expand': 'Open {payee}',
  'bundle.collapse': 'Close {payee}',
  'bundle.pickCategory': 'Choose a category for {payee}',
  'chip.label': '{category} {percent}%',
  'chip.a11y': 'File as {category}, {percent}% confidence',
  'chip.percent': '{percent}%',
  'chip.percentA11y': '{percent}% confidence',

  // No-suggestion group (manual pick)
  'noSuggestion.title': 'No suggestion',
  'noSuggestion.hint': {
    one: '{count} transaction · nothing reached {percent}%, pick by hand or lower the threshold',
    other: '{count} transactions · nothing reached {percent}%, pick by hand or lower the threshold',
  },
  'noSuggestion.showAll': 'Show all',
  'noSuggestion.showAllLoading': 'Reading the rest…',
  'noSuggestion.loadFailed': 'Could not read the rest of the queue.',

  // None tab: one card per payee, with its standing category answer.
  'none.noPayee': 'No payee',
  'none.categoryLabel': 'Category for {payee}',
  'none.categoryPlaceholder': 'Pick a category…',
  'none.showRows': { one: 'Show the row', other: 'Show the {count} rows' },
  'none.hideRows': 'Hide the rows',
  'none.filled': {
    one: '{count} row of {payee} filled as {category}',
    other: '{count} rows of {payee} filled as {category}',
  },
  'none.actionFailed': 'Could not save the category answer.',
  'none.count': '{payees} / {transactions}',
  'none.payees': { one: '{count} payee', other: '{count} payees' },
  'none.transactions': { one: '{count} transaction', other: '{count} transactions' },
  'none.partialLine': 'Showing payees among the newest {shown} of {count} transactions.',
  'none.rowsLoaded': { one: '{count} row loaded', other: '{count} rows loaded' },
  'none.appliesAll': 'Applies to every waiting transaction of this payee, including ones not loaded here.',

  // Rows
  'row.chooseCategory': 'Choose category…',
  'row.chooseA11y': 'Choose a category for {payee}',
  'row.unnamed': 'Unnamed transaction',
  'manual.belowThreshold': 'below the threshold',
  'manual.noSuggestion': 'no suggestion',
  'manual.failed': 'classification failed',
  'manual.notClassified': 'not classified',

  // Queue states
  'queue.loading': 'Loading the queue…',
  'queue.updating': 'Updating the list for the new threshold…',
  'queue.failed': 'Could not load the queue.',
  'queue.empty': 'Nothing left to categorize.',

  // Merchant panel: only the facts the bank sent are shown (never a map)
  'merchant.name': 'Merchant',
  'merchant.legalName': 'Legal name',
  'merchant.cnpj': 'CNPJ',
  'merchant.businessCategory': "Bank's category",
  'merchant.operationType': 'Operation type',
  'merchant.counterparty': 'PIX counterparty',

  // One by one
  'one.queueTitle': 'Queue',
  'one.queueLeft': '{count} left',
  'one.queueOrder': 'Highest confidence first',
  'one.progress': '{position} of {total}',
  'one.moreBelow': {
    one: '{count} more below',
    other: '{count} more below',
  },
  'one.allDone': 'All done. Nothing left to categorize.',
  'one.keys.enterKey': 'Enter',
  'one.keys.pick': 'pick',
  'one.keys.confirm': 'confirm',
  'one.keys.skip': 'leave out',
  'one.keys.search': 'search',
  'one.keys.undo': 'undo',
  'one.date': 'DATE',
  'one.account': 'ACCOUNT',
  'one.memo': 'MEMO',
  'one.raw': 'RAW BANK DESCRIPTION',
  'one.merchant': 'MERCHANT',
  'one.noMemo': '—',
  'one.suggestions': 'SUGGESTIONS · PRESS THE NUMBER OR CLICK TO FILE AND GO TO THE NEXT',
  'one.manualOnly': 'NO SUGGESTION FOR THIS ONE · PICK A CATEGORY',
  'one.search': 'Search another category…',
  'one.searchFirst': 'Search a category…',
  'one.confirm': 'Confirm {category}',
  'one.filedTo': 'filed to {category}',
  'one.filedLeft': 'in “Leaving uncategorized”',
  'strip.sending': 'sending…',
  'strip.title': 'LEAVING UNCATEGORIZED',
  'strip.hint':
    'Nothing is sent until you press Done. If you leave the page you will be asked first. Close or reload the tab and they are not sent: they come back next visit.',
  'strip.done': {
    one: 'Done · remove {count} from the list for everyone in the budget',
    other: 'Done · remove {count} from the list for everyone in the budget',
  },
  'leave.title': 'Rows in “Leaving uncategorized”',
  'leave.body': {
    one: '{count} transaction of {budget} is waiting to leave the list for everyone in that budget. Send it now?',
    other: '{count} transactions of {budget} are waiting to leave the list for everyone in that budget. Send them now?',
  },
  'leave.sending': 'Sending…',
  'leave.send': 'Send and leave',
  'leave.keep': 'Keep them and leave',
  'leave.stay': 'Stay',
  'leave.sendFailed': {
    one: '{count} could not be sent. Try again, or keep it and leave: it comes back next visit.',
    other: '{count} could not be sent. Try again, or keep them and leave: they come back next visit.',
  },
  'leave.sentSoFar': {
    one: '{count} sent.',
    other: '{count} sent.',
  },
  'leave.droppedNote': {
    one: '{count} more could not be sent for good and left the list.',
    other: '{count} more could not be sent for good and left the list.',
  },
  'one.skip': 'Leave uncategorized',
  'one.skipHint': 'Takes it off this list for everyone in the budget. You can still categorize it in the register.',
  'one.undoLast': 'Undo last',
  'one.stateHint': 'Why no chips: {state}.',
  'one.suggestionA11y': 'Suggestion {rank}: {category}, {percent}% confidence',
  'one.rowA11y': '{payee}, {amount}',

  // Actions and outcomes
  undo: 'Undo',
  'error.accept': 'Could not file these transactions.',
  'error.skipRefused': '{subject} was already categorized elsewhere, so it left the list on its own.',
  'error.skipRejected': '{subject} cannot be sent (not allowed, or it no longer exists), so it left the strip.',
  'toast.sending': 'These rows are being sent: they can no longer be undone.',
  'error.skip': 'Could not skip this transaction.',
  'error.bundleChanged':
    'That bundle changed from {expected} to {actual} transactions. The list is updated: check it and accept again.',
  'error.bundleChangedNoCounts': 'That bundle changed. The list is updated: check it and accept again.',
  'error.threshold': 'Could not save the confidence threshold.',
  'toast.filed': '{subject} → {category}',
  'toast.skipped':
    '{subject} moved to “Leaving uncategorized”. Nothing is sent until you press Done.',
  // Undo outcomes
  'undo.done': { one: 'Undid {count} transaction.', other: 'Undid {count} transactions.' },
  'undo.restored': {
    one: 'Undid {count} of {requested} transactions.',
    other: 'Undid {count} of {requested} transactions.',
  },
  'undo.alreadyRestored': {
    one: '{count} of them was already restored.',
    other: '{count} of them were already restored.',
  },
  'undo.changedSince': {
    one: '{count} changed since and was left as it is.',
    other: '{count} changed since and were left as they are.',
  },
  'undo.notReached': {
    one: '{count} could not be undone right now: try Undo again.',
    other: '{count} could not be undone right now: try Undo again.',
  },
  'toast.filedCount': { one: '{count} transaction filed', other: '{count} transactions filed' },
  'toast.bundle': {
    one: '{payee} · {count} transaction → {category}',
    other: '{payee} · {count} transactions → {category}',
  },

  // Run card (AI)
  'run.title': 'CATEGORIZE WITH AI',
  'run.button': 'Run AI',
  'run.confirmTitle': 'RUN AI',
  'run.confirmBody': {
    one: 'Ask AI about {count} transaction? The answers land on this page for you to accept or skip — a category in the bundles and the queue, a transfer in Transfers; nothing is applied automatically.',
    other: 'Ask AI about {count} transactions? The answers land on this page for you to accept or skip — a category in the bundles and the queue, a transfer in Transfers; nothing is applied automatically.',
  },
  'run.countLabel': 'How many to send',
  'run.countAll': 'All waiting ({count})',
  'run.countInvalid': 'Type a whole number from 1, or leave the field empty for everything waiting.',
  'run.countClamped': 'Only {max} can go now: this run takes {max}.',
  'run.checking': 'Checking what can be sent now…',
  'run.hourSpent': 'The hourly limit is used up: in about {minutes} min a slot frees.',
  'run.hourTrims':
    'The hourly limit of {limit} transactions allows {count} now; the rest waits for a free slot.',
  'run.confirmStart': 'Start run',
  'run.never': 'No run yet.',
  'run.waiting': 'Queued…',
  'run.running': 'Asking AI…',
  'run.finished': 'The last run finished.',
  'run.finishedCount':
    'Run finished: {done} of {total} suggested, {failures} could not be answered.',
  'run.failed': 'The last run failed.',
  'run.cancelled': 'The last run was cancelled.',
  'run.progress': { one: '{done} of {total} transaction', other: '{done} of {total} transactions' },
  'run.failures': {
    one: '{count} could not be answered; a later run retries it.',
    other: '{count} could not be answered; a later run retries them.',
  },
  'run.noKeyShared':
    'No AI key yet: save your own to categorize with AI, or ask for the shared key.',
  'run.noKeyServer': 'No AI key yet: this server has no shared key, so save your own.',
  'run.noKeyUnreadable': 'Your AI key cannot be read on this server. Save it again.',
  'run.failure.keyRejected': 'The run stopped: AI refused the key. Check it in OpenRouter and save it again.',
  'run.failure.keyRejectedMember':
    "The run stopped: AI refused the budget owner's key. Only the owner can check it in OpenRouter and save it again.",
  'run.failure.noCredits': 'The run stopped: the OpenRouter account behind the key has no credits left.',
  'run.failure.noCreditsMember':
    "The run stopped: the OpenRouter account behind the budget owner's key has no credits left. Only the owner can top it up or use another key.",
  'run.failure.jevUnavailable': 'The run stopped: AI was unavailable. Try again in a little while.',
  'run.failure.tooManyCategories':
    'The run stopped: this budget has more categories than one AI question can offer.',
  'run.failure.noCategories': 'The run stopped: this budget has no category a suggestion could name.',
  'run.failure.notConfigured': 'The run stopped: no AI key could be used. Save one to categorize.',
  'run.failure.notConfiguredMember':
    'The run stopped: no AI key could be used. The owner of this budget has to save one to categorize.',
  'run.failure.internal': 'The run stopped unexpectedly. Start it again.',
  'run.noKeyMember':
    'No AI key can be used: the owner of this budget has to save one, or the shared key has to be on.',
  'run.keyLink': 'AI key',
  'run.empty':
    'Nothing to ask about right now: no transaction waiting for an AI answer, whether it needs a category or looks like a transfer.',
  'run.startFailed': 'Could not start the run.',
  'run.loadFailed': 'Could not read the run status.',

  // Transfers tab: one card per payee whose waiting rows look like transfers.
  'transferPayee.payees': { one: '{count} payee', other: '{count} payees' },
  'transferPayee.transactions': { one: '{count} transaction', other: '{count} transactions' },
  'transferPayee.count': '{payees} / {transactions}',
  'transferPayee.loading': '…',
  'transferPayee.rows': { one: '{count} row', other: '{count} rows' },
  'transferPayee.dates': '{from} – {to}',
  'transferPayee.matchSummary': '{matched} of {total} with a matching row',
  'transferPayee.rowMatched': 'match',
  'transferPayee.rowAmbiguous': 'several matches',
  'transferPayee.rowUnmatched': 'no match',
  'transferPayee.with': 'Transfer with:',
  'transferPayee.accountLabel': 'Default account for the other side',
  'transferPayee.noAccount': 'No default account',
  'transferPayee.suggested': 'AI suggests {account}',
  'transferPayee.transfer': 'Transfer',
  'transferPayee.metadataAction': 'Rows with this metadata are transfers with {account}',
  'transferPayee.notTransfer': 'Not a transfer',
  'transferPayee.cpAgencyAccount': 'Agency {agency} / Account {account}',
  'transferPayee.cpDocument': 'Document {document}',
  'transferPayee.cpAgency': 'Agency {agency}',
  'transferPayee.cpAccount': 'Account {account}',
  'transferPayee.metadataTitle': 'Bank metadata',
  'transferPayee.metadataEmpty': 'No metadata stored for this row.',
  'transferPayee.metadataClose': 'Close',
  'transferPayee.metadataRaw': 'Raw JSON',
  'transferPayee.metadataA11y': 'View the metadata of {payee}',
  'transferPayee.createTitle': 'CREATE THE OTHER SIDE',
  'transferPayee.createHint': {
    one: 'No matching row for {count} row. Create the other side in {account}?',
    other: 'No matching row for {count} rows. Create the other side in {account}?',
  },
  'transferPayee.createPeers': { one: 'Create {count} other side in {account}', other: 'Create {count} other sides in {account}' },
  'transferPayee.answerToast': '{linked} linked, {unmatched} without a match',
  'transferPayee.peersToast': { one: '{count} other side created in {account}', other: '{count} other sides created in {account}' },
  'transferPayee.notTransferToast': { one: '{count} row marked as not a transfer', other: '{count} rows marked as not a transfer' },
  'transferPayee.undone': 'Undone',
  'transferPayee.failed': 'Could not read the transfer payees.',
  'transferPayee.retry': 'Try again',
  'transferPayee.actionFailed': 'Could not save the transfer answer.',
  'transferPayee.showRows': { one: 'Show the row', other: 'Show the {count} rows' },
  'transferPayee.hideRows': 'Hide the rows',

  // Multi-select (None rows and an open bundle's rows) and its selection bar.
  'toast.filedCountAs': {
    one: '{count} transaction → {category}',
    other: '{count} transactions → {category}',
  },
  'toast.skippedCount': {
    one: '{count} transaction moved to “Leaving uncategorized”. Nothing is sent until you press Done.',
    other: '{count} transactions moved to “Leaving uncategorized”. Nothing is sent until you press Done.',
  },
  'select.row': 'Select {payee}',
  'select.all': { one: 'Select the {count} row shown', other: 'Select all {count} rows shown' },
  'select.allShort': 'Select all',
  'select.hint': 'Ctrl or ⌘-click to pick rows, Shift-click for a range',
  'select.count': { one: '{count} selected · {total}', other: '{count} selected · {total}' },
  'select.categorizeAs': 'Categorize as…',
  'select.categorizeAsA11y': {
    one: 'Pick a category for the {count} selected transaction',
    other: 'Pick a category for the {count} selected transactions',
  },
  'select.clear': 'Clear',
  'select.clearA11y': 'Clear the selection (Esc)',

  'assigned.heading': 'ASSIGNED (UNDO STILL POSSIBLE)',
  'assigned.accounts': '{from} ⇄ {to}',
  'assigned.answerCategory': 'Answer for {payee}: {category}',
  'assigned.answerTransfer': 'Answer for {payee}: transfer with {account}',
  'assigned.answerTransferAnywhere': 'Answer for {payee}: transfer',
  'assigned.rows': { one: '{count} row linked', other: '{count} rows linked' },
  'assigned.withRule': 'rule saved',
  'transferPayee.accountRequired': 'Pick an account to save this rule and set the transfer answer.',
} as const;
