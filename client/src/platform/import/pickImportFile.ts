/**
 * pickImportFile — platform adapter for choosing an import file (CSV, TXT,
 * XLS/XLSX) shared by the budget and health importers.
 *
 * Web: a transient hidden `<input type="file">`; native: expo-document-picker.
 * Returns the file's raw bytes plus decoded text plus display metadata, or null
 * when the user cancels. Reading is centralized here so screens only deal
 * with parsed data.
 */

import { Platform } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';

import { decodeText } from './decodeText';

/** A picked statement file, fully read. */
export interface PickedImportFile {
  /** Base name for display ("extrato.xls"); the domain layer dispatches on it. */
  name: string;
  /** Raw file bytes — XLS is binary and cannot be decoded as text. */
  bytes: Uint8Array;
  /** The file's text (`decodeText`); empty for XLS. */
  text: string;
}

/** Extensions whose content is binary XLS and must be read as bytes. */
const XLS_EXTENSIONS = ['.xls', '.xlsx'];

/**
 * Acceptable content: the statement extensions plus their usual MIME/UTI
 * spellings. Binary `.xls` has no standard UTI, so the catch-all `public.data`
 * keeps it selectable on iOS.
 */
const PICKER_TYPES = [
  'text/csv',
  'text/comma-separated-values',
  'text/tab-separated-values',
  'text/plain',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'public.plain-text',
  'public.data',
];

const WEB_ACCEPT = ['.csv', '.txt', ...XLS_EXTENSIONS, ...PICKER_TYPES].join(',');

/** Optional restriction of the file chooser (see `pickImportFile`). */
export interface PickImportFileTypes {
  /** Native (expo-document-picker) MIME/UTI strings. */
  pickerTypes?: string[];
  /** Web `accept` items (extensions and/or MIME types, comma-joined). */
  webAccept?: string[];
}

async function pickWeb(webAccept?: string[]): Promise<PickedImportFile | null> {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = webAccept?.join(',') ?? WEB_ACCEPT;
  input.style.display = 'none';
  document.body.appendChild(input);
  try {
    const { promise, resolve } = Promise.withResolvers<FileList | null>();
    input.onchange = () => resolve(input.files);
    input.oncancel = () => resolve(null);
    input.click();
    const files = await promise;
    const file = files?.[0];
    if (!file) return null;
    return importFile(file.name, await file.arrayBuffer());
  } finally {
    input.remove();
  }
}

async function pickNative(pickerTypes?: string[]): Promise<PickedImportFile | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: pickerTypes ?? PICKER_TYPES,
    copyToCacheDirectory: true,
  });
  if (result.canceled || result.assets.length === 0) return null;
  const asset = result.assets[0];
  return readNativeFile(asset.uri, asset.name);
}

/** Read a local `file://` copy (the picker's cache copy, a shared file). */
async function readNativeFile(uri: string, name: string): Promise<PickedImportFile> {
  const response = await fetch(uri);
  return importFile(name, await response.arrayBuffer());
}

/** Statement import consumes `text` (XLS: `bytes`, it is binary); backup import consumes `bytes`. */
function importFile(name: string, buffer: ArrayBuffer): PickedImportFile {
  const bytes = new Uint8Array(buffer);
  const isXls = XLS_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext));
  return { name, bytes, text: isXls ? '' : decodeText(bytes) };
}

/**
 * Read a file another app opened in this one. iOS puts a copy in the app's
 * `Documents/Inbox` and never removes it, so reading one clears the earlier
 * ones: statements must not pile up there. The file itself stays until the
 * next share, because iOS may deliver the same URL twice on a cold start.
 */
export async function readSharedFile(uri: string, name: string): Promise<PickedImportFile> {
  const file = await readNativeFile(uri, name);
  await clearOldInboxCopies(uri, name).catch(() => {});
  return file;
}

async function clearOldInboxCopies(uri: string, name: string): Promise<void> {
  const inbox = /^.*\/Documents\/Inbox\//.exec(uri)?.[0];
  if (!inbox) return;
  const others = (await FileSystem.readDirectoryAsync(inbox)).filter((n) => n.normalize() !== name.normalize());
  await Promise.all(others.map((n) => FileSystem.deleteAsync(inbox + encodeURIComponent(n), { idempotent: true })));
}

/** Open the platform file chooser; null = user cancelled. */
export async function pickImportFile(types: PickImportFileTypes = {}): Promise<PickedImportFile | null> {
  return Platform.OS === 'web' ? pickWeb(types.webAccept) : pickNative(types.pickerTypes);
}
