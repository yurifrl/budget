/**
 * The Plan grid's wiring, built once: the plan page and the Archived page mount
 * the same grid — column header, group headers, rows, footer — from this one
 * hook, so the two pages read, total and narrow identically. `show` is the only
 * input that differs ('live' rows on Plan, 'archived' rows on /archived).
 */
import { useMemo, useRef, type ComponentRef, type RefObject } from 'react';
import { Pressable, View, type ViewInstance } from 'react-native';

import { useAppSelector } from '@/state/hooks';

import { accountOwners, type AccountOwners } from '@/domain/accountFilter';
import { accountView, type AccountView } from '@/domain/accountFigures';
import { PERSON_ALL } from '@/domain/people';
import type { Budget } from '@/domain/types';
import {
  archivedLine,
  buildPlanSections,
  dropRowOrder,
  type ArchivedLine,
  type PlanGridShow,
  type PlanSection,
} from '@/domain/planSections';
import { useBudgetMonth } from '@/state/useBudgetMonth';
import { useBudgetModel } from '@/state/useBudgetModel';
import { usePersonFilter } from '@/features/people';
import {
  selectAccountFilter,
  selectActiveMonth,
  selectPlanFilter,
  selectSelectedCategoryId,
  selectShowProgressBars,
} from '@/state/ui';
import { useBudgetShell } from '@/shell/context';
import type { AnchorAt, PlanGrid } from './types';
import { useBundleActions } from './useBundleActions';
import { useCollapsedGroups } from './useCollapsedGroups';
import { usePlanAdd } from './usePlanAdd';
import { usePlanDrag } from './usePlanDrag';
import { usePlanNumpad } from './usePlanNumpad';
import { usePlanOverlays } from './usePlanOverlays';
import { usePlanRowMenus } from './usePlanRowMenus';
import { usePlanSelection } from './usePlanSelection';
import { usePlanUndo } from './usePlanUndo';

/** Nothing archived (or nothing loaded): the line still renders its honest zero. */
const EMPTY_ARCHIVED: ArchivedLine = { count: 0, assigned: 0, activity: 0, available: 0 };

/** Nothing loaded yet: the budget-wide header with zeroed figures. */
const NO_VIEW: AccountView = {
  kind: 'budget',
  account: null,
  balance: 0,
  inCategories: 0,
  uncategorized: 0,
  ready: 0,
  debt: 0,
  setAside: 0,
  stillToFund: 0,
  budgetReady: 0,
};

/** No budget loaded yet: no groups or card links to look labels up in. */
const NO_OWNERS: AccountOwners = { groups: new Map(), cards: new Map() };

/** A screen's grid: the model's loading state, what the list draws, and the grid itself. */
export interface PlanGridModel {
  /** Undefined while any source is still loading. */
  budget: Budget | undefined;
  budgetId: string | null;
  isLoading: boolean;
  error: string | undefined;
  /** The sections the list draws (empty until the budget loads). */
  sections: readonly PlanSection[];
  /** The money archived categories hold this month (the Plan page's one line). */
  archived: ArchivedLine;
  /** The screen's root view: menus are absolutely positioned inside it. */
  screenRef: RefObject<ViewInstance | null>;
  /** Null until the budget loads — screens draw their loading state instead. */
  grid: PlanGrid | null;
}

export function usePlanGrid(show: PlanGridShow = 'live'): PlanGridModel {
  const shell = useBudgetShell();
  const { budget, budgetId, isLoading, error } = useBudgetModel();
  const byPerson = usePersonFilter(budget, budgetId, { activity: true });
  const month = useAppSelector((s) => selectActiveMonth(s));
  const bm = useBudgetMonth(budget, month);
  const filter = useAppSelector((s) => selectPlanFilter(s));
  const selectedId = useAppSelector((s) => selectSelectedCategoryId(s));
  const showProgressBars = useAppSelector((s) => selectShowProgressBars(s));
  const account = useAppSelector((s) => selectAccountFilter(s));
  const screenRef = useRef<ViewInstance>(null);
  const rowRefs = useRef(new Map<string, ComponentRef<typeof Pressable>>());
  const pillRefs = useRef(new Map<string, ComponentRef<typeof View>>());

  // All grid state sits above the loading state, so it survives a reload of
  // the budget. Bundles: expand state, drop/create/join actions.
  const bundleApi = useBundleActions(budget, budgetId);
  const groups = useCollapsedGroups();
  const selection = usePlanSelection(budgetId, month);
  const add = usePlanAdd(budget, budgetId, bundleApi, groups.expandGroup);
  const overlays = usePlanOverlays();
  const numpad = usePlanNumpad(shell.setNumpadOpen, rowRefs);
  const undo = usePlanUndo(budget, budgetId, month);
  const menus = usePlanRowMenus(budget, budgetId, bm, selection, show === 'archived');

  const owners = useMemo(() => (budget ? accountOwners(budget) : NO_OWNERS), [budget]);
  /** The selected account's header; budget-wide Ready to Assign while ACCOUNT_ALL. */
  const view = useMemo(
    () => (budget ? accountView(budget, bm, account, owners) : NO_VIEW),
    [budget, bm, account, owners],
  );
  const archived = useMemo(
    () => (budget ? archivedLine(budget, bm, byPerson.person, byPerson.activity, account) : EMPTY_ARCHIVED),
    [budget, bm, byPerson.person, byPerson.activity, account],
  );

  const sections = useMemo(
    () =>
      budget
        ? buildPlanSections({
            budget,
            bm,
            filter,
            person: byPerson.person,
            account,
            activity: byPerson.activity,
            collapsed: groups.collapsed,
            expandedBundles: bundleApi.expanded,
            addCatGroup: add.addCatGroup,
            addCatBundle: add.addCatBundle,
            show,
          })
        : [],
    [
      budget,
      bm,
      filter,
      groups.collapsed,
      add.addCatGroup,
      add.addCatBundle,
      byPerson.person,
      byPerson.activity,
      account,
      bundleApi.expanded,
      show,
    ],
  );
  /** Drop-target row keys in display order (category ids and `bundle:<id>`). */
  const rowOrder = useMemo(() => dropRowOrder(sections), [sections]);
  const drag = usePlanDrag({ isDesktop: shell.isDesktop, rowOrder, rowRefs, onDrop: bundleApi.drop });

  if (!budget || !budgetId) {
    return { budget, budgetId, isLoading, error, sections, archived, screenRef, grid: null };
  }

  // Menus are absolutely positioned inside this screen's root, whose offset
  // parent is the budget content shell — pageX alone mis-anchors at desktop
  // width. Convert a page point into screen-root space at press time (same
  // measureInWindow pattern as the 4rr Assign button).
  const anchorAt: AnchorAt = (pageX, pageY, cb) => {
    screenRef.current?.measureInWindow((sx, sy) => cb(pageX - sx, pageY - sy));
  };

  return {
    budget,
    budgetId,
    isLoading,
    error,
    sections,
    archived,
    screenRef,
    grid: {
      mode: show,
      budget,
      budgetId,
      bm,
      month,
      shell,
      byPerson,
      owners,
      account,
      view,
      selectedId,
      showActivity: !shell.isPhone,
      phoneActivity: shell.isPhone && byPerson.person !== PERSON_ALL,
      showProgressBars,
      selection,
      drag,
      menus,
      add,
      numpad,
      overlays,
      undo,
      groups,
      bundleApi,
      anchorAt,
      rowRefs,
      pillRefs,
    },
  };
}
