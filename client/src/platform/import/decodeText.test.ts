import { expect, test } from 'bun:test';

import { decodeText } from './decodeText';

const TEXT = 'Data,Categoria,Lançamento,Descrição,Entrada,Saída,Saldo do dia\n01/12/2026,PJ,PIX,PADARIA SÃO JOÃO,-,"R$ 10,00",0\n';
const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

test('UTF-8 stays UTF-8', () => {
  expect(decodeText(new TextEncoder().encode(TEXT))).toBe(TEXT);
});

test('a Latin-1 export reads with its accents', () => {
  expect(decodeText(latin1(TEXT))).toBe(TEXT);
});

test('Windows-1252 punctuation', () => {
  expect(decodeText(Uint8Array.of(0x80, 0x20, 0x93, 0xe7, 0x94, 0x96))).toBe('€ “ç”–');
});

test('a replacement character that is really in a UTF-8 file does not trigger the fallback', () => {
  const text = 'Descrição \uFFFD';
  expect(decodeText(new TextEncoder().encode(text))).toBe(text);
});
