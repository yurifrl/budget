/** Reading an imported row (pure): the typed file row, and the other party from the counterparty object or the description. */
import { describe, expect, test } from 'bun:test';

import { otherPartyOf, partyFromDescription, statementRowOf } from './statement-row';

const contabilizei = (description: string, counterparty?: Record<string, string | null>) => ({
  source: 'contabilizei',
  line: 2,
  description,
  type: 'PIX',
  ...(counterparty ? { counterparty } : {}),
});
const party = (metadata: unknown, opts: { text?: string | null; amount?: number; importId?: string | null } = {}) =>
  otherPartyOf({ metadata, text: opts.text ?? null, amount: opts.amount ?? -1000, importId: opts.importId === undefined ? 'YNAB:-1000:2026-03-12:x:1' : opts.importId });
const nobody = { name: null, document: null, documentType: null, bankCode: null, ispb: null, branch: null, accountNumber: null };

describe('partyFromDescription', () => {
  test('name, document, branch and account over several lines', () => {
    expect(partyFromDescription('Pix enviado - Yuri freire lima\r\n***.***.**8-44\r\nAgência: 0001 / Conta: *****417')).toEqual({
      name: 'Yuri freire lima',
      document: '***.***.**8-44',
      branch: '0001',
      account: '*****417',
    });
  });

  test('run together on one line', () => {
    expect(partyFromDescription('Pix enviado - Yuri Freire Lima … Agência: 0001 / Conta: *****612')).toEqual({
      name: 'Yuri Freire Lima',
      document: null,
      branch: '0001',
      account: '*****612',
    });
    expect(partyFromDescription('Pix enviado - ACME 12.345.678/0001-** Agencia: 1 / Conta: 123-4')).toEqual({
      name: 'ACME',
      document: '12.345.678/0001-**',
      branch: '1',
      account: '123-4',
    });
  });

  test('a name alone, and text that names nobody', () => {
    expect(partyFromDescription('Pix recebido YURI FREIRE LIMA LTDA')).toEqual({ name: 'YURI FREIRE LIMA LTDA', document: null, branch: null, account: null });
    for (const text of ['Compra Pre-Pago Visa\r\nCONTABILIZEI TECNOLOGIA LCURITIBA     BR', 'Tarifa - Mensalidade', 'Pix enviadoX', '']) {
      expect(partyFromDescription(text)).toEqual({ name: null, document: null, branch: null, account: null });
    }
  });
});

describe('otherPartyOf', () => {
  test('stored forms through the normalizers', () => {
    const metadata = contabilizei('Pix enviado - Yuri freire lima\r\n***.***.**8-44\r\nAgência: 0001 / Conta: *****417');
    expect(party(metadata)).toEqual({
      ...nobody,
      direction: 'receiver',
      name: 'Yuri freire lima',
      document: '********844',
      documentType: 'cpf',
      branch: '0001',
      accountNumber: '*****417',
    });
    // A description that does not say which way it went: money in means the other side paid.
    const unsaid = contabilizei('Pagamento - X\nAgência: 1 / Conta: 22-3');
    expect([party(unsaid, { amount: 1000 })!.direction, party(unsaid)!.direction]).toEqual(['payer', 'receiver']);
  });

  test('the counterparty object wins; the text fills what it lacks', () => {
    const description = 'Pix recebido YURI FREIRE LIMA LTDA\n397.***.***-44\nAgência: 9395 / Conta: 00109466';
    expect(party(contabilizei(description, { name: null, document: null, agency: '1234-5', account: null }))).toEqual({
      ...nobody,
      direction: 'payer',
      name: 'YURI FREIRE LIMA LTDA',
      document: '397******44',
      documentType: 'cpf',
      branch: '1234',
      accountNumber: '109466',
    });
  });

  test('a character the source cut out of a punctuated document is a hidden position', () => {
    const description = (document: string) => `Pix enviado - Yuri freire lima\r\n${document}\r\nAgência: 0001 / Conta: *****417`;
    expect(party(contabilizei(description('***.***.**…-44')))).toMatchObject({ document: '*********44', documentType: 'cpf', accountNumber: '*****417' });
    // The app's own counterparty reading skips such a line, and sends none.
    const counterparty = { name: 'Yuri freire lima', document: null, agency: '0001', account: '*****417' };
    expect(party(contabilizei(description('***.***.**…-44'), counterparty))).toMatchObject({ document: '*********44' });
    // More than one character cut: the positions are unknown, so nothing is stored.
    expect(party(contabilizei(description('***.***.…-44')))).toMatchObject({ document: null, accountNumber: '*****417' });
  });

  test('bare digits are a document only on the line the real texts put it on', () => {
    const bare = [
      'Recarga celular\r\n11987654321',
      'Pagamento de boleto\r\n54066665000127',
      'Pix enviado - X\r\n11987654321',
      'Pagamento\r\n11987654321\r\nAgência: 0001 / Conta: 22-3',
      'Pix enviado - X\r\nChave\r\n11987654321\r\nAgência: 0001 / Conta: 22-3',
    ];
    for (const text of bare) expect([text, partyFromDescription(text).document]).toEqual([text, null]);
    expect(partyFromDescription('Pix enviado - X\r\n54066665000127\r\nAgência: 0001 / Conta: 22-3').document).toBe('54066665000127');
    expect(partyFromDescription('Pagamento de boleto\r\n54.066.665/0001-27').document).toBe('54.066.665/0001-27');
    // The same guess made by the app's counterparty reading is not taken either.
    const guessed = { name: null, document: '11987654321', agency: null, account: null };
    expect(party(contabilizei('Recarga celular\r\n11987654321', guessed))).toBeNull();
  });

  test('enviado and recebido say which side it is, whatever the sign of the amount', () => {
    expect(party(contabilizei('Pix enviado - X'), { amount: 1000 })!.direction).toBe('receiver');
    expect(party(contabilizei('Pix recebido X'), { amount: -1000 })!.direction).toBe('payer');
    expect(party(contabilizei('TED - X\nAgência: 1 / Conta: 22-3'), { amount: 1000 })!.direction).toBe('payer');
  });

  test('a name the app took together with the bank account is cut there', () => {
    const text = 'Pix enviado - Yuri Freire Lima … Agência: 0001 / Conta: *****612';
    const counterparty = { name: 'Yuri Freire Lima … Agência: 0001 / Conta: *****612', document: null, agency: '0001', account: '*****612' };
    expect(party(contabilizei(text, counterparty))!.name).toBe('Yuri Freire Lima');
  });

  test('a row with no parsed data gets no name from another bank\'s wording', () => {
    for (const text of [
      'Transferência enviada pelo Pix - FULANO - •••.123.456-•• - BANCO (0260) Agência: 1 Conta: 22-3',
      'Pix recebido de FULANO',
      'Pix enviado para FULANO',
      'TED enviada - FULANO',
    ]) {
      expect([text, party(null, { text })]).toEqual([text, null]);
    }
  });

  test('no match, no party', () => {
    expect(party(contabilizei('Compra Pre-Pago Visa\r\nCONTABILIZEI TECNOLOGIA', { name: null, document: null, agency: null, account: null }))).toBeNull();
  });

  test('other banks files are not read, unless written the Contabilizei way', () => {
    expect(party({ source: 'nubank-conta', line: 2, description: 'Pix recebido - FULANO' })).toBeNull();
    expect(party({ source: 'csv', line: 2, description: 'Pix enviado - F\nAgência: 1 / Conta: 22-3' })).toMatchObject({ branch: '0001', accountNumber: '22-3' });
  });

  test('a row with no parsed data: the stored text, and a name only for a file without row ids', () => {
    const text = 'Pix recebido YURI FREIRE LIMA LTDA';
    expect(party(null, { text })).toMatchObject({ name: 'YURI FREIRE LIMA LTDA' });
    expect(party(null, { text, importId: 'nubank:abc:2026-03-12:1000' })).toBeNull();
    expect(party(null, { text, importId: null })).toBeNull();
    expect(party(null, { text: 'Pix enviado - F Agência: 0001 / Conta: *****417', importId: null })).toMatchObject({ accountNumber: '*****417' });
    expect(party(null, { text: 'NETFLIX.COM' })).toBeNull();
  });
});

const NO_COUNTERPARTY = { counterparty_name: null, counterparty_document: null, counterparty_agency: null, counterparty_account: null };

describe('statementRowOf', () => {
  test('each source field to its column, and the line as sent', () => {
    expect(statementRowOf({ source: 'nubank-conta', line: 3, id: 'abc', description: 'Padaria\ncentro', columns: { a: 'b' } }, 'x,y')).toEqual({
      source: 'nubank-conta',
      line_number: 3,
      original_line: 'x,y',
      description: 'Padaria\ncentro',
      external_id: 'abc',
      card: null,
      entry_type: null,
      ...NO_COUNTERPARTY,
    });
    expect(statementRowOf({ source: 'itau-fatura-xls', line: 4, card: '*3537', description: 'Academia' })).toMatchObject({ card: '*3537', original_line: null });
    expect(statementRowOf(contabilizei('d'))).toMatchObject({ entry_type: 'PIX', external_id: null });
  });

  test('the other party as the parser wrote it: nothing normalized, nothing from the text', () => {
    const counterparty = { name: ' Ana  Dias', document: '10035635515', agency: '1', account: '0123-4' };
    expect(statementRowOf({ source: 'contabilizei', description: 'Pix', counterparty })).toMatchObject({
      counterparty_name: ' Ana  Dias', counterparty_document: '10035635515', counterparty_agency: '1', counterparty_account: '0123-4',
    });
    const description = 'Pix enviado - Ana\nAgência: 0001 / Conta: 777-1';
    expect(statementRowOf({ source: 'contabilizei', description, counterparty: { name: ' ', document: 5, agency: null } })).toMatchObject(NO_COUNTERPARTY);
  });

  test('without a sent line it is rebuilt from the cells; NUL never reaches the database', () => {
    const columns = { date: '17/03/2025', amount: '-1,00', 'column 4': 'extra', description: 'PIX' };
    expect(statementRowOf({ source: 'itau-extrato-txt', line: 1, columns })!.original_line).toBe('17/03/2025;PIX;-1,00;extra');
    expect(statementRowOf({ source: 'csv', columns: { Data: 'd', Valor: '1' } })!.original_line).toBe('Data: d\nValor: 1');
    expect(statementRowOf({ source: 'csv', line: 1.5, description: 'a\0b' })).toMatchObject({ line_number: null, description: 'ab' });
  });

  test('nothing says it came from a file', () => {
    expect(statementRowOf(null)).toBeNull();
    expect(statementRowOf({ paymentData: {} })).toBeNull();
    expect(statementRowOf(null, 'a;b')).toMatchObject({ source: null, original_line: 'a;b' });
  });
});
