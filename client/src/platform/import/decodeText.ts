/** Bytes 0x80-0x9F in Windows-1252; the five it leaves undefined stay control characters. */
const CP1252_HIGH =
  '\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F' +
  '\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178';

/** The file itself contains an encoded U+FFFD, so one in the text is no sign of a bad decode. */
function hasReplacementChar(bytes: Uint8Array): boolean {
  return bytes.some((b, i) => b === 0xef && bytes[i + 1] === 0xbf && bytes[i + 2] === 0xbd);
}

function decodeWindows1252(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (const b of bytes) parts.push(b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : String.fromCharCode(b));
  return parts.join('');
}

/**
 * Text of a statement file: UTF-8, or Windows-1252 (a superset of Latin-1's
 * letters) when the bytes are not valid UTF-8, as many Brazilian banks export.
 * Written without `fatal` or the `windows-1252` label: the native engine's
 * TextDecoder may offer neither.
 */
export function decodeText(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes);
  return text.includes('\uFFFD') && !hasReplacementChar(bytes) ? decodeWindows1252(bytes) : text;
}
