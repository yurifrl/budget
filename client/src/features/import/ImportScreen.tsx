/**
 * Import-transactions page — bank/YNAB statement import. Desktop renders the
 * form and review table below; phones and tablets render `mobile/`.
 *
 * Flow: pick a file (web file input / native document picker, or a file
 * shared to the app) and an account (suggested from the file's format)
 * → parse (`parseStatementFile`: Contabilizei CSV, Nubank CSV, Itaú extrato
 * TXT/XLS, generic CSV) → an unrecognized CSV layout opens a column mapper whose
 * mapping is persisted per account via {@link ImportMappingStoreToken} →
 * review parsed rows in a paginated, editable table (exclude rows, edit
 * date/payee/memo/amounts, associate statement payees with budget payees) →
 * bulk import (`POST /transactions/bulk`), saving payee associations as
 * per-payee 'contains' rename rules so future statements auto-resolve.
 *
 * A page (budget/import route), not a modal: the Accounts toolbar opens it
 * via the shell (`openImportTransactions` → router.push).
 */

import { useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';

import { Combobox } from '@/ui/combobox';

import { accountTypeLabel } from '@/features/banks';
import { GhostButton } from '@/ui/bits';
import { MappingSection } from './flow/MappingSection';
import { ReviewSection } from './flow/ReviewSection';
import { styles } from './flow/styles';
import { useImportFlow, type ImportFlow } from './flow/useImportFlow';
import { MobileImport } from './mobile/MobileImport';
import { ManagePayeesModal } from '@/features/payees';
import { useBudgetShell } from '@/shell/context';
import { t } from './i18n';

/**
 * Import-transactions page. Renders nothing useful before a budget exists;
 * the shell only routes here once a budget is active.
 */
export function ImportScreen() {
  const shell = useBudgetShell();
  const { account: accountParam } = useLocalSearchParams<{ account?: string }>();
  const flow = useImportFlow(accountParam, { showsResult: !shell.isDesktop });

  if (!flow.budgetId) {
    return (
      <View style={styles.screen}>
        <Text style={styles.hint}>{t('screen.needBudget')}</Text>
      </View>
    );
  }

  return (
    <>
      {shell.isDesktop ? <DesktopImport flow={flow} /> : <MobileImport flow={flow} />}
      {flow.payeesOpen ? <ManagePayeesModal visible={flow.payeesOpen} onClose={() => flow.setPayeesOpen(false)} /> : null}
    </>
  );
}

function DesktopImport({ flow }: { flow: ImportFlow }) {
  const { accounts, account, pickAccount, fileName, chooseFile, stage, rawText, drafts, rulesError, error, importing, setPayeesOpen } = flow;
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
      <View style={[styles.lockable, importing && styles.locked]}>
      <View style={styles.hero}>
        <Text style={styles.heroTitle}>{t('screen.title')}</Text>
        <Text style={styles.heroSub}>{t('screen.subtitle')}</Text>
      </View>

      {error ? <Text style={styles.errorText}>{error}</Text> : null}

      <View style={styles.section}>
        <Text style={styles.fieldLabel}>{account?.suggested ? t('account.labelSuggested') : t('account.label')}</Text>
        <Combobox
          value={account?.name ?? ''}
          onChangeText={() => {}}
          onPick={pickAccount}
          options={(accounts.data ?? [])
            .filter((a) => !a.closed)
            .map((a) => ({ key: a.id, label: a.name, sub: accountTypeLabel(a.type) }))}
          placeholder={t('account.placeholder')}
          chevron
          pickOnly
          accessibilityLabel={t('account.a11y')}
        />
      </View>

      <View style={styles.section}>
        <Text style={styles.fieldLabel}>{t('file.label')}</Text>
        <View style={styles.fileRow}>
          <GhostButton label={t('file.choose')} onPress={() => void chooseFile()} />
          <Text style={styles.fileName} numberOfLines={1}>
            {fileName ?? t('file.none')}
          </Text>
          <GhostButton label={t('file.managePayees')} onPress={() => setPayeesOpen(true)} />
        </View>
        <Text style={styles.hint}>{t('file.hint')}</Text>
      </View>

      {stage === 'mapping' && rawText ? <MappingSection flow={flow} /> : null}

      {stage === 'preview' && drafts ? <ReviewSection flow={flow} drafts={drafts} /> : null}

      {rulesError ? <Text style={styles.errorText}>{rulesError}</Text> : null}
      </View>
    </ScrollView>
  );
}
