/**
 * System URLs entering the native app. A statement file opened from another
 * app (iOS share sheet, `CFBundleDocumentTypes` in app.config.ts) arrives as
 * a `file://` URL: it is held for the import page. Deep links pass through.
 */
import type { NativeIntent } from 'expo-router';

import { readSharedFile } from '@/platform/import/pickImportFile';
import { pendingImportFile, routeSystemUrl } from '@/platform/import/sharedFile';

export const redirectSystemPath: NonNullable<NativeIntent['redirectSystemPath']> = ({ path }) =>
  routeSystemUrl(path, pendingImportFile, readSharedFile);
