import { describe, expect, test } from 'bun:test';

import { matchRule } from './payees';
import { directionOf, sourceRule, sourceText, transferSourceKey } from './transferSources';

const row = (over: Partial<Parameters<typeof transferSourceKey>[0]> = {}) => ({
  transaction_id: 't1',
  account_id: 'nubank',
  amount: 200_000,
  bank_text: 'Transferência Recebida|YURI FREIRE LIMA',
  ...over,
});

describe('transfer sources', () => {
  test('one source: same account, direction and text, whatever the case and surrounding spaces', () => {
    const a = transferSourceKey(row());
    expect(transferSourceKey(row({ transaction_id: 't2', amount: 5 }))).toBe(a);
    expect(transferSourceKey(row({ transaction_id: 't3', bank_text: '  Transferência Recebida|Yuri Freire Lima ' }))).toBe(a);
  });

  test('another account, direction or text is another source', () => {
    const a = transferSourceKey(row());
    expect(transferSourceKey(row({ account_id: 'itau' }))).not.toBe(a);
    expect(transferSourceKey(row({ amount: -200_000 }))).not.toBe(a);
    expect(transferSourceKey(row({ bank_text: 'Transferência Recebida|OUTRA PESSOA' }))).not.toBe(a);
    // Accents count, as they do for a rule.
    expect(transferSourceKey(row({ bank_text: 'Transferencia Recebida|YURI FREIRE LIMA' }))).not.toBe(a);
  });

  test('a row without a bank text is a source of its own and offers no rule', () => {
    expect(transferSourceKey(row({ bank_text: null }))).not.toBe(transferSourceKey(row({ transaction_id: 't2', bank_text: '  ' })));
    expect(sourceRule(row({ bank_text: ' ' }))).toBeNull();
    expect(sourceText(null)).toBeNull();
  });

  test('the rule a source saves fires for every row of the source and for no other text', () => {
    const rule = { ...sourceRule(row({ bank_text: ' Pix enviado Yuri ' }))!, replacement: 'Transfer : Empresa' };
    expect(rule).toMatchObject({ match_type: 'is', condition: 'Pix enviado Yuri' });
    const texts = ['Pix enviado Yuri', 'PIX ENVIADO YURI', 'pix enviado yuri'];
    for (const text of texts) {
      // Same key as the source, and the rule fires on the trimmed text an import hands it.
      expect(transferSourceKey(row({ bank_text: text }))).toBe(transferSourceKey(row({ bank_text: ' Pix enviado Yuri ' })));
      expect(matchRule(rule, text.trim())).toBe(true);
    }
    expect(matchRule(rule, 'Pix enviado Yuri 2')).toBe(false);
  });

  test('direction is the sign', () => {
    expect(directionOf(-1)).toBe('out');
    expect(directionOf(1)).toBe('in');
  });
});
