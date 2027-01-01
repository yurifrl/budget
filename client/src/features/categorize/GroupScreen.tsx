import { useState, useEffect, useRef, useMemo, type ComponentRef } from "react";
import {
  ScrollView,
  Text,
  View,
  StyleSheet,
  useWindowDimensions,
} from "react-native";
import { useRouter, useLocalSearchParams } from "expo-router";
import { useSetCategorizeSettingsMutation } from "@/budget/data/api";
import { useGroupWork } from "./useGroupWork";
import { useAppSelector } from "@/state/hooks";
import { selectActiveBudgetId } from "@/state/ui";
import { useBudgetModel } from "@/state/useBudgetModel";
import { useBudgetShell } from "@/shell/context";
import { DuplicatesView, duplicatesTabLabel, useDuplicateCount, useDuplicates } from "@/features/duplicates";
import { TransferToast, useTransfers } from "@/features/transfers";
import { colors } from "@/ui/theme";
import { Glyph, Action, r, Segments, Sheet } from "@/ui/ReviewControls";
import { TransfersView } from "./TransfersView";
import { useTransferPayees } from "./useTransferPayees";
import { useTransferCardCount } from "./useTransferCardCount";
import { thresholdLabel, thresholdPercent, thresholdFromX } from "./page.logic";
import { GroupNotice } from "./GroupNotice";
import { PayeeList } from "./PayeeList";
import { Editor } from "./ReviewEditor";
import {
  categorySelections,
  exact,
  isMerge,
  payeeRows,
  type Draft,
} from "./review.logic";
import { initialFilters, visiblePayees } from "./filters.logic";
import { t } from "./i18n";

export function TransferReviewScreen() {
  const id = useAppSelector(selectActiveBudgetId);
  const { budget } = useBudgetModel();
  const suggestions = useTransfers({ budgetId: id, accountId: null });
  const transfers = useTransferPayees({ budgetId: id, active: true, showToast: suggestions.showToast });
  const duplicates = useDuplicates({ budgetId: id, showToast: suggestions.showToast });
  const [tab, setTab] = useState<"transfers" | "duplicates">("transfers");
  const transferCount = useTransferCardCount(id);
  const duplicateCount = useDuplicateCount(id);
  const router = useRouter();
  const shell = useBudgetShell();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <View
      style={[
        r.flex,
        {
          backgroundColor: colors.bg,
          paddingTop: shell.isDesktop ? 0 : shell.contentTopPad,
        },
      ]}
    >
      {/* Room at the end, so the toast never covers the last step's Undo. */}
      <ScrollView
        ref={scroll}
        contentContainerStyle={{ padding: shell.isPhone ? 14 : 26, paddingBottom: 80, gap: 20 }}
      >
        <View style={r.wrap}>
          <Action
            icon="arrow-left"
            label={t("screen.title")}
            iconOnly={shell.isPhone}
            onPress={() => router.navigate("/categorize")}
          />
          <Text style={r.title}>{t("view.transfers")}</Text>
        </View>
        <View style={{ width: "100%", maxWidth: 420 }}>
          <Segments
            fit
            value={tab}
            pick={setTab}
            choices={[
              ["transfers", t("view.transfers"), transferCount],
              ["duplicates", duplicatesTabLabel(), duplicateCount],
            ]}
          />
        </View>
        {tab === "duplicates" ? (
          <DuplicatesView duplicates={duplicates} />
        ) : (
          <TransfersView
            transfers={transfers}
            suggestions={suggestions}
            onShowBankData={() => scroll.current?.scrollTo({ y: 0, animated: true })}
            accounts={budget?.accounts ?? []}
          />
        )}
      </ScrollView>
      {/* Outside the scroll: the Undo stays in sight on a long page. */}
      <TransferToast toast={suggestions.toast} />
    </View>
  );
}
export function GroupScreen() {
  const id = useAppSelector(selectActiveBudgetId);
  return id ? <Groups key={id} budgetId={id} /> : null;
}
function Groups({ budgetId }: { budgetId: string }) {
  const { entry, payee } = useLocalSearchParams<{
    entry?: string;
    payee?: string;
  }>();
  const { budget } = useBudgetModel();
  const transferCount = useTransferCardCount(budgetId);
  const duplicateCount = useDuplicateCount(budgetId);
  const opened = useRef<string | undefined>(undefined);
  const router = useRouter(),
    shell = useBudgetShell();
  const { width } = useWindowDimensions();
  const mobile = width < 970;
  const [saved, save] = useState<Record<string, Draft>>({});
  const [selection, choose] = useState<string | null>(null);
  const [search, filter] = useState("");
  const [filters, setFilters] = useState(initialFilters);
  const [limit, more] = useState(60);
  const [listVersion, resetList] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [dismissed, hide] = useState<string[]>([]);
  const {
    run: submitWork,
    settings,
    threshold,
    query,
    data,
    lastApplied,
    busy,
    status,
    asking,
    failed,
    retry,
    report,
    undoState,
    undoLast,
  } = useGroupWork(budgetId);
  const [write, writeState] = useSetCategorizeSettingsMutation();
  const send = (
    input: Parameters<typeof submitWork>[0],
    key: string,
    keys?: string[],
    done?: () => void,
  ) =>
    submitWork(input, (count) => {
      done?.();
      if (input.action === "apply" || input.action === "merge") {
        save((prev) => {
          const next = { ...prev };
          for (const k of keys ?? [key]) delete next[k];
          return next;
        });
        back();
      } else if (input.action === "suggest" && count) {
        back();
        filter("");
        hide([]);
        setFilters(initialFilters);
        more(60);
        resetList((v) => v + 1);
      }
    });
  useEffect(() => {
    if (!entry || opened.current === entry || !budget) return;
    const ids = new Set(entry.split(","));
    const payments = budget.transactions.filter((tx) => ids.has(tx.id));
    if (!payments.length) return;
    opened.current = entry;
    const key = "entry:" + entry;
    const rules = [
      ...new Set(payments.map((tx) => tx.bankText || tx.payee).filter(Boolean)),
    ].map(exact);
    save((prev) => ({
      ...prev,
      [key]: {
        name:
          (payments[0].counterpartyName &&
          payments.every(
            (tx) =>
              tx.counterpartyKey &&
              tx.counterpartyKey === payments[0].counterpartyKey,
          ) &&
          rules.length > 1
            ? payments[0].counterpartyName
            : payments[0].payee) ||
          rules[0]?.condition ||
          "",
        rules,
        entryIds: [...ids],
        owner: payments[0].payee,
        source: "user",
      },
    }));
    choose(key);
  }, [entry, budget]);
  const cards = useMemo(
    () => payeeRows(data, saved, dismissed, threshold),
    [data, saved, dismissed, threshold],
  );
  useEffect(() => {
    if (!payee || !data || opened.current === payee) return;
    const name = data.groups.find((g) => g.id === payee)?.name;
    const row = cards.find(
      (item) => item.key === payee || (name && item.members.includes(name)),
    );
    if (!row) return;
    opened.current = payee;
    setFilters(initialFilters);
    // A direct link can target a card hundreds of places down the queue.
    filter(row.draft.name);
    choose(row.key);
  }, [cards, data, payee]);
  const list = useMemo(
    () => visiblePayees(cards, filters, search),
    [cards, filters, search],
  );
  const shown = useMemo(() => categorySelections(list, limit), [list, limit]);
  const selected = selection
    ? cards.find((row) => row.key === selection)
    : undefined;
  const active = selected ?? (!mobile ? list[0] : undefined);
  const current = active?.key;
  const draft = active?.draft;
  const total =
    data?.groups.reduce((s, g) => s + (g.pending_count ?? g.count), 0) ?? 0;
  const raw =
    data?.groups.filter((g) => !g.source || g.source === "auto") ?? [];
  const rawCount = raw.reduce((s, g) => s + g.count, 0);
  const canSuggestMerge = raw.length > 1 && raw.some((g) => (g.pending_count ?? g.count) > 0);
  function start(d: Draft = { name: "", rules: [exact("")] }, replaces: string[] = []) {
    const key = "draft:" + Date.now();
    setFilters(initialFilters);
    filter("");
    save((prev) => {
      const next: typeof prev = { ...prev, [key]: { ...d, source: "user" } };
      for (const k of replaces) delete next[k];
      return next;
    });
    choose(key);
  }
  const back = () => {
    choose(null);
    if (entry || payee) {
      if (payee) filter("");
      opened.current = undefined;
      router.setParams({ entry: undefined, payee: undefined });
    }
  };
  const run = (
    <Action
      active
      label={asking ? t("jev.asking") : t("group.ask")}
      icon="creation"
      disabled={busy || (!shown.length && !canSuggestMerge)}
      onPress={() => setConfirm(true)}
    />
  );
  return (
    <View
      style={[
        r.flex,
        {
          backgroundColor: colors.bg,
          paddingTop: shell.isDesktop ? 0 : shell.contentTopPad,
        },
      ]}
    >
      <View
        style={[r.flex, { padding: mobile ? 13 : 22, gap: mobile ? 11 : 15 }]}
      >
        {mobile && draft ? (
          <View style={r.inline}>
            <Action
              icon="chevron-left"
              label={t("group.back")}
              iconOnly
              onPress={back}
            />
            <Text style={[width < 390 ? r.sub : r.heading, r.flex]}>
              {draft.origin
                ? t("review.split")
                : t(isMerge(draft) ? "group.merge" : "review.payee")}
            </Text>
            {run}
          </View>
        ) : (
          <>
            <View style={r.wrap}>
              <Text style={[mobile ? r.heading : r.title, r.flex]}>
                {t("screen.title")}
              </Text>
              <Action
                icon="swap-horizontal"
                small={mobile}
                label={t("view.transfers")}
                count={transferCount !== undefined && duplicateCount !== undefined ? transferCount + duplicateCount : undefined}
                onPress={() => router.push("/transfers" as never)}
              />
              {!mobile && (
                <Action
                  active
                  label={t("group.new")}
                  icon="plus"
                  onPress={() => start()}
                />
              )}
            </View>
            <View
              style={[
                r.panel,
                r.inline,
                { padding: mobile ? 12 : 16, gap: mobile ? 12 : 24 },
              ]}
            >
              <View style={[r.flex, { gap: 4 }]}>
                <Text style={r.eyebrow}>{t("header.threshold")}</Text>
                <View style={r.inline}>
                  <ThresholdSlider
                    value={threshold}
                    disabled={!settings.data || writeState.isLoading}
                    onChange={(confidenceThreshold) =>
                      void write({ budgetId, confidenceThreshold })
                        .unwrap()
                        .catch(() => report(t("header.error")))
                    }
                  />
                  <Text style={r.sub}>{thresholdLabel(threshold)}</Text>
                </View>
              </View>
              {!mobile && (
                <View
                  style={{
                    borderLeftWidth: 1,
                    borderColor: colors.reviewLine,
                    paddingLeft: 22,
                  }}
                >
                  <Text style={r.eyebrow}>{t("review.queue")}</Text>
                  <Text style={r.heading}>{total}</Text>
                </View>
              )}
              {run}
            </View>
          </>
        )}
        <GroupNotice
          text={status}
          failed={failed}
          busy={busy}
          retry={retry}
          dismiss={() => report("")}
        >
          {undoLast && (
            <Action
              label={t("undo")}
              small
              icon="undo"
              disabled={undoState.isLoading}
              onPress={undoLast}
            />
          )}
        </GroupNotice>
        <View style={[r.flex, r.pane, { flexDirection: "row", gap: 14 }]}>
          <PayeeList
            key={listVersion}
            budgetId={budgetId}
            hidden={mobile && !!draft}
            mobile={mobile}
            busy={busy}
            loading={query.isLoading}
            rows={list}
            categories={data?.categories ?? []}
            filters={filters}
            limit={limit}
            more={more}
            setFilters={(v) => {
              choose(null);
              setFilters(v);
            }}
            current={current}
            choose={choose}
            start={start}
            suggest={(names) =>
              void send(
                { budget_id: budgetId, action: "suggest", payee_names: names },
                "",
              )
            }
            search={search}
            filter={(v) => {
              choose(null);
              filter(v);
            }}
            failure={failed ? status : undefined}
            merge={(merges, keys, done) =>
              void send(
                { budget_id: budgetId, action: "merge", merges },
                "",
                keys,
                done,
              )
            }
            setCategory={(key, chosen) => {
              const row = cards.find((card) => card.key === key);
              if (row)
                save((prev) => ({ ...prev, [key]: { ...row.draft, chosen } }));
            }}
            accept={(classifications, revision, keys) =>
              void send(
                { budget_id: budgetId, action: "apply", classifications, revision },
                "",
                keys,
              )
            }
          />
          {draft && current && data ? (
            <Editor
              key={current + lastApplied + (undoState.fulfilledTimeStamp ?? "")}
              initial={draft}
              budgetId={budgetId}
              mobile={mobile}
              busy={busy}
              remember={(d) => {
                choose(current);
                save((prev) => ({ ...prev, [current]: d }));
              }}
              split={(d) => start(d)}
              dismiss={() => {
                if (draft.ai) hide([...dismissed, draft.name]);
                save((prev) => {
                  const next = { ...prev };
                  delete next[current];
                  return next;
                });
                back();
              }}
              suggest={(selection) =>
                void send(
                  {
                    budget_id: budgetId,
                    action: "suggest_categories",
                    selections: [selection],
                  },
                  current,
                )
              }
              merge={(item) =>
                void send(
                  { budget_id: budgetId, action: "merge", merges: [item] },
                  current,
                )
              }
              apply={(args) =>
                void send(
                  { budget_id: budgetId, action: "apply", draft: args },
                  current,
                )
              }
            />
          ) : !mobile ? (
            <View style={[r.flex, r.panel, r.center]}>
              <Glyph
                name="check-circle-outline"
                color={colors.mint}
                size={38}
              />
              <Text style={r.heading}>
                {query.isLoading ? t("queue.loading") : t("group.empty")}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
      {confirm && (
        <Sheet
          title={t("group.ask")}
          close={() => setConfirm(false)}
          footer={
            <Action
              label={t("review.cancel")}
              onPress={() => setConfirm(false)}
            />
          }
        >
          <View style={r.item}>
            <Action
              active
              icon="call-merge"
              label={t("jev.merge")}
              disabled={busy || !canSuggestMerge}
              onPress={() => {
                setConfirm(false);
                void send({ action: "suggest", budget_id: budgetId }, "");
              }}
            />
            <Text style={r.note}>
              {t("jev.mergeHelp", { count: rawCount })}
            </Text>
          </View>
          <View style={r.item}>
            <Action
              accent
              icon="tag-outline"
              label={t("jev.categories") + " · " + shown.length}
              disabled={busy || !shown.length}
              onPress={() => {
                setConfirm(false);
                void send(
                  {
                    action: "suggest_categories",
                    budget_id: budgetId,
                    selections: shown,
                  },
                  "",
                );
              }}
            />
            <Text style={r.note}>
              {t(shown.length ? "jev.categoryHelp" : "jev.noPending")}
            </Text>
          </View>
          <Text style={r.note}>{t("jev.review")}</Text>
        </Sheet>
      )}
    </View>
  );
}
function ThresholdSlider({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? value;
  const percent = thresholdPercent(shown);
  const from = (x: number) => thresholdFromX(x, width);
  return (
    <View
      style={styles.sliderTouch}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      onStartShouldSetResponder={() => !disabled}
      onMoveShouldSetResponder={() => !disabled}
      onResponderGrant={(e) => setDraft(from(e.nativeEvent.locationX))}
      onResponderMove={(e) => setDraft(from(e.nativeEvent.locationX))}
      onResponderRelease={(e) => {
        const next = from(e.nativeEvent.locationX);
        setDraft(null);
        onChange(next);
      }}
      accessibilityRole="adjustable"
      accessibilityLabel={t("header.thresholdLabel")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => {
        if (disabled) return;
        const step = e.nativeEvent.actionName === "increment" ? 0.05 : -0.05;
        onChange(
          Math.round(Math.max(0, Math.min(1, value + step)) * 100) / 100,
        );
      }}
    >
      <View pointerEvents="none" style={styles.track}>
        <View style={[styles.fill, { width: `${percent}%` }]} />
      </View>
      <View
        pointerEvents="none"
        style={[styles.knob, { left: `${percent}%` }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  sliderTouch: { flex: 1, height: 26, justifyContent: "center" },
  track: {
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.border2,
    overflow: "hidden",
  },
  fill: { height: 6, borderRadius: 3, backgroundColor: colors.indigo2 },
  knob: {
    position: "absolute",
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: colors.indigo3,
    borderWidth: 2,
    borderColor: colors.card,
    transform: [{ translateX: -7 }],
  },
});
