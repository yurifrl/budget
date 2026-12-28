/** The column mapper's choices, shared by the desktop and phone mappers. Labels resolve at read time. */

import { t } from '../i18n';
import type { ColumnKey } from '../parsers';

/** Roles the mapper exposes; `amount` is the alternative to outflow+inflow. */
export const COLUMN_ROLES: { key: ColumnKey; readonly label: string }[] = [
  { key: 'date', get label() { return t('mapping.roleDate'); } },
  { key: 'payee', get label() { return t('mapping.rolePayee'); } },
  { key: 'memo', get label() { return t('mapping.roleMemo'); } },
  { key: 'outflow', get label() { return t('mapping.roleOutflow'); } },
  { key: 'inflow', get label() { return t('mapping.roleInflow'); } },
  { key: 'amount', get label() { return t('mapping.roleAmount'); } },
];

export const DELIMITERS: { value: string; readonly label: string }[] = [
  { value: ',', get label() { return t('mapping.delimiterComma'); } },
  { value: ';', get label() { return t('mapping.delimiterSemicolon'); } },
  { value: '\t', get label() { return t('mapping.delimiterTab'); } },
];
