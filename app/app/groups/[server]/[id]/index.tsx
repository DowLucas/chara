import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  View,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  RefreshControl,
  Modal,
  Pressable,
  ActivityIndicator,
  TextInput,
} from 'react-native';
import { hapticLongPress, hapticSelect, hapticWarning } from '@/lib/haptics';
import { showAlert } from '@/lib/app-alert';
import { ActionSheet, openNativeActionSheet } from '@/components/ActionSheet';
import { Feather } from '@expo/vector-icons';
import { router, useLocalSearchParams, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TopBar } from '@/components/TopBar';
import { ContentContainer } from '@/components/ContentContainer';
import { IconButton } from '@/components/IconButton';
import { Button } from '@/components/Button';
import { Stamp } from '@/components/Stamp';
import { MoneyText } from '@/components/MoneyText';
import { Avatar, AvatarStack } from '@/components/Avatar';
import { GroupAvatar } from '@/components/GroupAvatar';
import { EmptyState } from '@/components/EmptyState';
import { Text } from '@/components/Text';
import { GroupEmptyState } from '@/components/GroupEmptyState';
import { addExpenseHref, importHref } from '@/components/GroupEmptyState.helpers';
import {
  apiFor,
  avatarImageSourceOn,
  Group,
  Expense,
  Balance,
  GroupMember,
  Settlement,
  SettlementSuggestion,
} from '@/lib/api';
import { useTranslation } from 'react-i18next';
import { useAccount } from '@/lib/accounts';
import { formatMinorUnits, decimalToMinor, formatDate } from '@/lib/i18n';
import { initialsOf, makeNameShortener } from '@/lib/name';
import { isPopupJustClosed, markPopupClosed } from '@/lib/popup-guard';
import { setLastActiveGroup } from '@/lib/preferences';
import { subscribeGroupChanged, notifyGroupChanged } from '@/lib/group-refresh';
import { computeStandings, expensesInvolvingMember } from '@/lib/standings';
import { directionColor, directionOf } from '@/lib/balance-summary';
import { filterMenuEntries, matchesExpenseQuery } from '@/lib/expense-search';
import {
  EXPENSE_PAGE_SIZE,
  appendExpensePage,
  hasMoreExpenses,
  isNearBottom,
  needsAllExpenses,
} from '@/lib/expense-pages';
import { categoryIcon } from '@/lib/categories';
import { displayHostFor, isMainHostedServer } from '@/lib/server-url';
import { fontDisplay, fontBody, fontBodyMedium, fontMono, fontMonoMedium, fontSize, spacing } from '@/lib/theme';
import { makeStyles, useColors } from '@/lib/theme-context';

const fmtAmount = (minor: string, currency: string, relative?: boolean) =>
  formatMinorUnits(minor, currency, { relative });


export default function GroupDetailScreen() {
  const colors = useColors();
  const styles = useStyles();
  const { server, id, tab: initialTab } = useLocalSearchParams<{
    server: string;
    id: string;
    tab?: string;
  }>();
  const serverUrl = decodeURIComponent(server ?? '');
  const api = apiFor(serverUrl);
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  // "You" must resolve to this server's account, not the default account.
  const user = useAccount(serverUrl)?.user ?? null;
  const [group, setGroup] = useState<Group | null>(null);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  // The list is fetched a page at a time. A refresh re-fetches everything
  // already loaded, so it doesn't collapse back to the first page.
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadedCount = useRef(0);
  const loadingMoreRef = useRef(false);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [suggestions, setSuggestions] = useState<SettlementSuggestion[]>([]);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const closeInfo = () => {
    markPopupClosed();
    setInfoOpen(false);
  };
  // Multi-select merge (expenses/Overview tab). Long-press a row to enter.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [merging, setMerging] = useState(false);

  function exitSelect() {
    setSelectMode(false);
    setSelectedIds([]);
  }
  function toggleSelect(expenseId: string) {
    hapticSelect();
    setSelectedIds((prev) =>
      prev.includes(expenseId)
        ? prev.filter((x) => x !== expenseId)
        : [...prev, expenseId],
    );
  }
  function enterSelect(expenseId: string) {
    hapticLongPress();
    setSelectMode(true);
    setSelectedIds([expenseId]);
  }

  async function handleMerge() {
    if (merging || selectedIds.length < 2) return;
    const selected = expenses.filter((e) => selectedIds.includes(e.id));
    const payer = selected[0].paid_by_id;
    if (!selected.every((e) => e.paid_by_id === payer)) {
      showAlert({
        title: t('groupDetail.merge.cantTitle'),
        message: t('groupDetail.merge.differentPayers'),
      });
      return;
    }
    const currency = selected[0].currency;
    if (!selected.every((e) => e.currency === currency)) {
      showAlert({
        title: t('groupDetail.merge.cantTitle'),
        message: t('groupDetail.merge.differentCurrencies'),
      });
      return;
    }
    const r = await showAlert({
      title: t('groupDetail.merge.confirmTitle'),
      message: t('groupDetail.merge.confirmBody', { count: selected.length }),
      buttons: [
        { key: 'cancel', label: t('common.cancel'), style: 'cancel' },
        { key: 'merge', label: t('groupDetail.merge.action'), style: 'default' },
      ],
    });
    if (r !== 'merge') return;
    setMerging(true);
    try {
      await api.mergeExpenses(id, { source_expense_ids: selectedIds });
      notifyGroupChanged(serverUrl, id);
      exitSelect();
      await load();
    } catch (e: any) {
      showAlert({
        title: t('groupDetail.merge.errorTitle'),
        message: e?.message || String(e),
      });
    } finally {
      setMerging(false);
    }
  }

  const load = useCallback(async () => {
    if (!id || !serverUrl) return;
    const limit = Math.max(EXPENSE_PAGE_SIZE, loadedCount.current);
    const [g, e, b, p, s] = await Promise.allSettled([
      api.getGroup(id),
      api.listExpenses(id, { limit, offset: 0 }),
      api.listGroupBalances(id),
      api.listSettlements(id),
      api.listSettlementSuggestions(id),
    ]);
    if (g.status === 'fulfilled') {
      setGroup(g.value);
      setMembers(g.value.members);
    }
    if (e.status === 'fulfilled') {
      setExpenses(e.value);
      loadedCount.current = e.value.length;
      setHasMore(hasMoreExpenses(e.value.length, limit));
    }
    if (b.status === 'fulfilled') setBalances(b.value);
    if (p.status === 'fulfilled') setSettlements(p.value);
    if (s.status === 'fulfilled') setSuggestions(s.value);
    setLoaded(true);
  }, [id, serverUrl]);

  useEffect(() => { load(); }, [load]);

  const loadMore = useCallback(async () => {
    if (!id || !serverUrl || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await api.listExpenses(id, {
        limit: EXPENSE_PAGE_SIZE,
        offset: loadedCount.current,
      });
      setExpenses((prev) => {
        const next = appendExpensePage(prev, page);
        loadedCount.current = next.length;
        return next;
      });
      setHasMore(hasMoreExpenses(page.length, EXPENSE_PAGE_SIZE));
    } catch {
      // Stop here rather than retry in a loop; pull to refresh tries again.
      setHasMore(false);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [id, serverUrl]);

  // Re-fetch every time the screen regains focus (e.g. returning from the
  // settle flow), so balances + suggestions reflect any settlements the user
  // just recorded.
  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Remember this group as the homescreen widget's "add expense" target.
  // `Group` has no last-activity timestamp, so recency is tracked here as
  // the user actually opens groups.
  useEffect(() => {
    if (!group || !serverUrl) return;
    void setLastActiveGroup({ serverUrl, groupId: group.id, name: group.name });
  }, [serverUrl, group]);

  // Also subscribe to explicit group-changed notifications from mutators
  // (add-expense, settle, etc.). useFocusEffect alone misses cases where the
  // screen is already focused or where navigation doesn't re-trigger focus.
  useEffect(() => {
    if (!id || !serverUrl) return;
    const unsub = subscribeGroupChanged(serverUrl, id, () => { load(); });
    return unsub;
  }, [serverUrl, id, load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  // Settings hub replaces the old Edit + Archive menu items. The hub itself
  // gates owner-only lifecycle actions, so the entry is visible to every
  // member — non-owners get the read-only view + leave CTA. Activity stays
  // alongside it. See
  // docs/superpowers/specs/2026-05-23-group-settings-design.md.
  const me = members.find((m) => m.user_id === user?.id);

  const validInitialTab =
    initialTab === 'standings' || initialTab === 'payments' ? initialTab : 'overview';
  const [tab, setTab] = useState<'overview' | 'standings' | 'payments'>(validInitialTab);
  const [expandedMemberId, setExpandedMemberId] = useState<string | null>(null);
  type SortKey = 'expense_date' | 'created_at' | 'amount_desc' | 'amount_asc';
  const [sortBy, setSortBy] = useState<SortKey>('expense_date');
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortOptions = [
    {
      label: t('groupDetail.sortByExpenseDate'),
      onPress: () => setSortBy('expense_date'),
    },
    {
      label: t('groupDetail.sortByCreatedAt'),
      onPress: () => setSortBy('created_at'),
    },
    {
      label: t('groupDetail.sortByAmountDesc'),
      onPress: () => setSortBy('amount_desc'),
    },
    {
      label: t('groupDetail.sortByAmountAsc'),
      onPress: () => setSortBy('amount_asc'),
    },
  ];
  function openSortMenu() {
    if (isPopupJustClosed()) return;
    if (openNativeActionSheet(t('groupDetail.sortTitle'), sortOptions)) return;
    setSortMenuOpen(true);
  }
  function sortLabel(k: SortKey): string {
    switch (k) {
      case 'expense_date': return t('groupDetail.sortByExpenseDate');
      case 'created_at': return t('groupDetail.sortByCreatedAt');
      case 'amount_desc': return t('groupDetail.sortByAmountDesc');
      case 'amount_asc': return t('groupDetail.sortByAmountAsc');
    }
  }

  // Filter the expenses list by who paid. null = everyone. "Only mine" is the
  // current user's member id.
  const [filterPayerId, setFilterPayerId] = useState<string | null>(null);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  function closeSearch() {
    setSearchQuery('');
    setSearchOpen(false);
  }
  const filterOptions = filterMenuEntries(members, me?.id).map((entry) => {
    switch (entry.kind) {
      case 'search':
        return { label: t('groupDetail.searchTitle'), onPress: () => setSearchOpen(true) };
      case 'all':
        return { label: t('groupDetail.filterAll'), onPress: () => setFilterPayerId(null) };
      case 'payer':
        return {
          label: entry.mine
            ? t('groupDetail.filterMine')
            : (members.find((m) => m.id === entry.memberId)?.name ?? ''),
          onPress: () => setFilterPayerId(entry.memberId),
        };
    }
  });
  function openFilterMenu() {
    if (isPopupJustClosed()) return;
    if (openNativeActionSheet(t('groupDetail.filterTitle'), filterOptions)) return;
    setFilterMenuOpen(true);
  }
  function filterLabel(): string {
    if (!filterPayerId) return t('groupDetail.filterAll');
    if (filterPayerId === me?.id) return t('groupDetail.filterMine');
    return members.find((m) => m.id === filterPayerId)?.name ?? t('groupDetail.filterAll');
  }
  // Context-aware shortener: each member resolves to the shortest
  // unambiguous label within this group ("Lucas" if unique, "Lucas H." on
  // first-name collision, "Lucas Heinonen" if also colliding).
  const shortenMember = useMemo(
    () => makeNameShortener(members.map((m) => m.name)),
    [members],
  );
  const sortedExpenses = expenses.slice().sort((a, b) => {
    if (sortBy === 'amount_desc' || sortBy === 'amount_asc') {
      // Mixed-currency groups: sort by minor units regardless of currency.
      // Within a single currency this is the obvious "biggest first" / "smallest
      // first" order; across currencies it groups by raw magnitude, which is
      // fine for a quick browse but not a financial calculation.
      const am = decimalToMinor(a.amount);
      const bm = decimalToMinor(b.amount);
      return sortBy === 'amount_desc' ? bm - am : am - bm;
    }
    const ad = sortBy === 'expense_date' ? (a.expense_date ?? a.created_at) : a.created_at;
    const bd = sortBy === 'expense_date' ? (b.expense_date ?? b.created_at) : b.created_at;
    return bd.localeCompare(ad);
  });

  // Filter, search and the other sorts work on the loaded list, so pull in
  // the remaining pages while one of them is on.
  const wantsAll = needsAllExpenses({ filterPayerId, searchQuery, sortBy });
  useEffect(() => {
    if (wantsAll && hasMore && !loadingMore) loadMore();
  }, [wantsAll, hasMore, loadingMore, loadMore]);

  const visibleExpenses = sortedExpenses
    .filter((e) => !filterPayerId || e.paid_by_id === filterPayerId)
    .filter((e) =>
      matchesExpenseQuery(e, members.find((m) => m.id === e.paid_by_id)?.name, searchQuery),
    );

  const myBalance = balances.find((b) => b.user_id === user?.id);
  const myNet = myBalance ? decimalToMinor(myBalance.net_balance) : 0;
  const memberInitials = members.map((m) => ({
    initials: initialsOf(m.name),
    source: avatarImageSourceOn(serverUrl, m),
  }));


  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <TopBar
        left={
          <View style={styles.topLeft}>
            <IconButton
              icon="arrow-left"
              onPress={() => {
                // Coming from onboarding/scan there's no back-stack to pop,
                // so fall back to home (which lists groups).
                if (router.canGoBack()) router.back();
                else router.replace('/(tabs)');
              }}
              label={t('common.back')}
            />
            <TouchableOpacity
              onPress={() => setInfoOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={t('groupDetail.openInfoLabel')}
              hitSlop={8}
              activeOpacity={0.6}
              style={styles.titleChip}
            >
              {id && <GroupAvatar serverUrl={serverUrl} groupId={id} size={18} />}
              <Text style={styles.titleChipText} numberOfLines={1} ellipsizeMode="tail">
                {group?.name ?? t('common.dash')}
              </Text>
            </TouchableOpacity>
          </View>
        }
        right={
          <View style={{ flexDirection: 'row' }}>
            <IconButton
              icon="user-plus"
              onPress={() => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/invite`)}
              label={t('groupDetail.inviteLabel')}
            />
            <IconButton
              icon="bar-chart-2"
              onPress={() => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/stats`)}
              label={t('groupDetail.statsLabel')}
            />
            <IconButton
              icon="settings"
              onPress={() => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/settings`)}
              label={t('groupSettings.settings')}
            />
          </View>
        }
      />
      {/* Hero: pinned below the top bar, doesn't scroll with the list.
          Group name lives in the top bar now; the hero is balance + avatars. */}
      <View style={styles.hero}>
        <ContentContainer>
        <View style={styles.heroRow}>
          <View style={styles.heroBalanceCol}>
            {myNet === 0 ? (
              // Settled state lives where the big number would. Sized to
              // match the balance line so the eye lands here, not on a
              // small caption.
              <Text style={styles.heroSettled} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.5}>{t('groupDetail.settledUp')}</Text>
            ) : (
              <>
                <Text style={styles.heroBalanceLabel} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
                  {myNet > 0 ? t('groupDetail.youreOwed') : t('groupDetail.youOwe')}
                </Text>
                <MoneyText
                  value={fmtAmount(String(Math.abs(myNet)), group?.currency ?? 'SEK')}
                  style={[styles.heroBalance, { color: myNet > 0 ? colors.moss : colors.brick }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.5}
                />
              </>
            )}
          </View>
          <TouchableOpacity
            onPress={() => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/members`)}
            accessibilityRole="button"
            accessibilityLabel={t('groupDetail.membersLabel', { count: members.length })}
            hitSlop={8}
            activeOpacity={0.6}
            style={styles.membersChip}
          >
            <AvatarStack people={memberInitials} tone="paper" />
            <Feather name="chevron-right" size={16} color={colors.lead} />
          </TouchableOpacity>
        </View>
        </ContentContainer>
      </View>

      {/* Tabs: pinned, also don't scroll. */}
      <View style={styles.tabBar}>
        <ContentContainer style={styles.tabRow}>
        <TouchableOpacity
          onPress={() => setTab('overview')}
          style={[styles.tab, tab === 'overview' && styles.tabActive]}
          activeOpacity={0.7}
        >
          <Text style={[styles.tabLabel, tab === 'overview' && styles.tabLabelActive]}>
            {t('groupDetail.tabOverview')}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setTab('payments')}
          style={[styles.tab, tab === 'payments' && styles.tabActive]}
          activeOpacity={0.7}
        >
          <Text style={[styles.tabLabel, tab === 'payments' && styles.tabLabelActive]}>
            {t('groupDetail.tabPayments')}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setTab('standings')}
          style={[styles.tab, tab === 'standings' && styles.tabActive]}
          activeOpacity={0.7}
        >
            <Text style={[styles.tabLabel, tab === 'standings' && styles.tabLabelActive]}>
              {t('groupDetail.tabStandings')}
            </Text>
        </TouchableOpacity>
        </ContentContainer>
      </View>

      {/* Only the tab body scrolls. Hero + tabs stay pinned above. */}
      <ScrollView
        style={styles.scroll}
        scrollEventThrottle={200}
        onScroll={(ev) => {
          if (tab === 'overview' && hasMore && isNearBottom(ev.nativeEvent)) loadMore();
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.graphite}
          />
        }
      >
        <ContentContainer>
        {tab === 'payments' ? (
          <>
            {/* To Be Paid: suggested settlements from outstanding balances.
                Tapping a row jumps to the settle flow. */}
            <View style={styles.listHeader}>
              <Text style={styles.listHeaderLabel}>
                {t('groupDetail.paymentsToBePaidHeading', { count: suggestions.length })}
              </Text>
            </View>
            <View style={styles.listRule} />
            {suggestions.length === 0 ? (
              <EmptyState title={t('groupDetail.paymentsAllSettled')} />
            ) : (
              suggestions.map((s, i) => {
                const fromMember = members.find((m) => m.id === s.from_member_id);
                const toMember = members.find((m) => m.id === s.to_member_id);
                const fromIsYou = fromMember?.user_id === user?.id;
                const toIsYou = toMember?.user_id === user?.id;
                const fromName = fromIsYou
                  ? t('expenseDetail.you')
                  : shortenMember(fromMember?.name) ?? t('common.dash');
                const toName = toIsYou
                  ? t('expenseDetail.you')
                  : shortenMember(toMember?.name) ?? t('common.dash');
                return (
                  <View
                    key={`${s.from_member_id}-${s.to_member_id}-${s.currency}-${i}`}
                    style={styles.row}
                  >
                    <View style={styles.rowLeft}>
                      <Text style={styles.rowTitle} numberOfLines={2}>
                        {t('groupDetail.paymentRow', { from: fromName, to: toName })}
                      </Text>
                    </View>
                    {/* Colored only when it's about you: paying out is
                        brick, receiving is moss, others are graphite. */}
                    <MoneyText
                      value={fmtAmount(String(decimalToMinor(s.amount)), s.currency)}
                      style={[
                        styles.rowAmount,
                        { color: fromIsYou ? colors.brick : toIsYou ? colors.moss : colors.graphite },
                      ]}
                    />
                  </View>
                );
              })
            )}

            {/* History: actual settlements that were recorded. Reverted
                rows stay visible with a strike-through. */}
            <View style={[styles.listHeader, styles.sectionGap]}>
              <Text style={styles.listHeaderLabel}>
                {t('groupDetail.paymentsHistoryHeading', { count: settlements.length })}
              </Text>
            </View>
            <View style={styles.listRule} />
            {settlements.length === 0 ? (
              <EmptyState title={t('groupDetail.paymentsHistoryEmpty')} />
            ) : (
              settlements.map((s) => {
                const fromMember = members.find((m) => m.id === s.from_member_id);
                const toMember = members.find((m) => m.id === s.to_member_id);
                const fromIsYou = fromMember?.user_id === user?.id;
                const toIsYou = toMember?.user_id === user?.id;
                const fromName = fromIsYou
                  ? t('expenseDetail.you')
                  : shortenMember(fromMember?.name) ?? t('common.dash');
                const toName = toIsYou
                  ? t('expenseDetail.you')
                  : shortenMember(toMember?.name) ?? t('common.dash');
                const reverted = !!s.reverted_at;
                // Revert window: 24h from creation, only the payer or payee
                // may invoke it (server enforces; we just hide the action).
                const createdAt = new Date(s.created_at).getTime();
                const withinRevertWindow = Date.now() - createdAt < 24 * 60 * 60 * 1000;
                const canRevert = !reverted && withinRevertWindow && (fromIsYou || toIsYou);
                const onRevert = async () => {
                  const result = await showAlert({
                    title: t('groupDetail.paymentRevertTitle'),
                    message: t('groupDetail.paymentRevertBody', { from: fromName, to: toName, amount: fmtAmount(String(decimalToMinor(s.amount)), s.currency) }),
                    buttons: [
                      { key: 'cancel', label: t('common.cancel'), style: 'cancel' },
                      { key: 'revert', label: t('groupDetail.paymentRevert'), style: 'destructive' },
                    ],
                  });
                  if (result === 'revert') {
                    try {
                      if (!id) return;
                      await api.revertSettlement(id, s.id);
                      hapticWarning();
                      await load();
                    } catch (e: any) {
                      showAlert({ title: t('groupDetail.paymentRevertError'), message: e?.message || String(e) });
                    }
                  }
                };
                return (
                  <TouchableOpacity
                    key={s.id}
                    style={styles.row}
                    activeOpacity={canRevert ? 0.7 : 1}
                    onPress={canRevert ? onRevert : undefined}
                  >
                    <View style={styles.rowLeft}>
                      <Text
                        style={[
                          styles.rowTitle,
                          reverted && styles.rowTitleSettled,
                        ]}
                        numberOfLines={2}
                      >
                        {t('groupDetail.paymentRow', { from: fromName, to: toName })}
                      </Text>
                      <Text style={styles.rowMeta}>
                        {formatDate(s.created_at)}
                        {s.method && s.method !== 'manual' ? ` · ${s.method}` : ''}
                        {reverted ? ` · ${t('groupDetail.paymentReverted')}` : ''}
                      </Text>
                    </View>
                    <MoneyText
                      value={fmtAmount(String(decimalToMinor(s.amount)), s.currency)}
                      style={[
                        styles.rowAmount,
                        // Moss marks a completed payment you were part of;
                        // payments between others stay neutral.
                        { color: reverted ? colors.lead : fromIsYou || toIsYou ? colors.moss : colors.graphite },
                        reverted && { textDecorationLine: 'line-through' },
                      ]}
                    />
                  </TouchableOpacity>
                );
              })
            )}
          </>
        ) : tab === 'standings' ? (
          <>
            {members.length === 0 ? (
              <EmptyState
                title={t('groupDetail.standingsEmptyTitle')}
                body={t('groupDetail.standingsEmptyBody')}
              />
            ) : (
              (() => {
                const rows = computeStandings(members, balances);
                const memberById = new Map(members.map((mm) => [mm.id, mm]));
                // Iterate the SORTED rows and resolve each member by id, so the
                // name/avatar always matches its balance. Pairing members[i]
                // with rows[i] by index broke once computeStandings started
                // sorting by net (the values reordered, the names didn't).
                return rows.map((row) => {
                  const m = memberById.get(row.memberId);
                  if (!m) return null;
                  // Standings show net balance per currency (positive = owed,
                  // negative = owes). The expanded body lists every expense the
                  // member is involved in — either as payer or as a split
                  // participant — so members who only owe still surface their
                  // history here.
                  const memberExpenses = expensesInvolvingMember(expenses, m.id);
                  const isYou = m.user_id === user?.id;
                  const expanded = expandedMemberId === m.id;
                  const initials = initialsOf(m.name);
                  return (
                  <View key={m.id} style={styles.memberCard}>
                    <TouchableOpacity
                      activeOpacity={0.7}
                      onPress={() => setExpandedMemberId(expanded ? null : m.id)}
                      style={styles.memberCardHeader}
                    >
                      <View style={styles.standingLeft}>
                        <Avatar initials={initials} source={avatarImageSourceOn(serverUrl, m)} />
                        <View style={styles.standingTextWrap}>
                          <Text style={styles.rowTitle} numberOfLines={1}>
                            {isYou ? t('expenseDetail.you') : shortenMember(m.name)}
                          </Text>
                          <Text style={styles.rowMeta}>
                            {t('groupDetail.expensesCount', { count: memberExpenses.length })}
                          </Text>
                        </View>
                      </View>
                      <View style={styles.memberCardHeaderRight}>
                        <View style={styles.totalsCol}>
                          {row.isSettled ? (
                            <Text style={styles.rowMeta}>{t('groupDetail.settledUp')}</Text>
                          ) : (
                            // Direction in words, amount unsigned. Your own row
                            // is colored relative to you; other members' rows
                            // are about them and the group, so they stay
                            // graphite — green next to Anna used to mean
                            // "Anna is owed", possibly by you.
                            row.entries.map(({ currency, netMinor }) => (
                              <View key={currency} style={styles.totalEntry}>
                                <MoneyText
                                  value={formatMinorUnits(Math.abs(netMinor), currency)}
                                  style={[
                                    styles.memberCardTotal,
                                    isYou && { color: directionColor(directionOf(netMinor), colors) },
                                  ]}
                                />
                                <Text
                                  style={[
                                    styles.rowMeta,
                                    isYou && { color: directionColor(directionOf(netMinor), colors) },
                                  ]}
                                >
                                  {isYou
                                    ? netMinor < 0
                                      ? t('groupDetail.youOwe')
                                      : t('groupDetail.youreOwed')
                                    : netMinor < 0
                                      ? t('groupDetail.owesGroup')
                                      : t('groupDetail.owedByGroup')}
                                </Text>
                              </View>
                            ))
                          )}
                        </View>
                        <Feather
                          name={expanded ? 'chevron-up' : 'chevron-down'}
                          size={18}
                          color={colors.lead}
                        />
                      </View>
                    </TouchableOpacity>
                    {expanded && (
                      <View style={styles.memberCardBody}>
                        {memberExpenses.length === 0 ? (
                          <Text style={[styles.rowMeta, { paddingVertical: spacing.s3 }]}>
                            {t('groupDetail.memberNoExpenses')}
                          </Text>
                        ) : (
                          memberExpenses
                            .slice()
                            .sort((a, b) => {
                              // Newest first by expense_date, fall back to created_at.
                              const ad = a.expense_date ?? a.created_at;
                              const bd = b.expense_date ?? b.created_at;
                              return bd.localeCompare(ad);
                            })
                            .map((e) => (
                              <TouchableOpacity
                                key={e.id}
                                style={styles.memberExpenseRow}
                                activeOpacity={0.7}
                                onPress={() =>
                                  router.push({
                                    pathname: '/expenses/[server]/[id]',
                                    params: { server: encodeURIComponent(serverUrl), id: e.id, groupId: id },
                                  })
                                }
                              >
                                <View style={styles.memberExpenseIcon}>
                                  <Feather
                                    name={categoryIcon(e.category)}
                                    size={16}
                                    color={colors.graphite}
                                  />
                                </View>
                                <View style={styles.memberExpenseText}>
                                  <Text style={styles.rowTitle} numberOfLines={1}>
                                    {e.title}
                                  </Text>
                                  <Text style={styles.rowMeta}>
                                    {e.expense_date ? formatDate(e.expense_date) : formatDate(e.created_at)}
                                  </Text>
                                </View>
                                <MoneyText
                                  value={fmtAmount(String(decimalToMinor(e.amount)), e.currency)}
                                  style={styles.memberExpenseAmount}
                                />
                              </TouchableOpacity>
                            ))
                        )}
                      </View>
                    )}
                  </View>
                );
                });
              })()
            )}
          </>
        ) : (
          <>
        {/* Expenses header */}
        <View style={styles.listHeader}>
          <Text style={styles.listHeaderLabel} numberOfLines={1}>
            {t('groupDetail.expensesTotal', { count: visibleExpenses.length })}
          </Text>
          <View style={styles.listHeaderActions}>
            {expenses.length > 0 && (
              <TouchableOpacity
                onPress={openFilterMenu}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={t('groupDetail.filterTitle')}
                hitSlop={8}
                style={styles.filterBtn}
              >
                <Feather name="filter" size={13} color={filterPayerId || searchQuery ? colors.graphite : colors.lead} />
                <Text
                  style={[styles.listHeaderRight, styles.filterLabel, filterPayerId && { color: colors.graphite }]}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                >
                  {filterLabel()}
                </Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={openSortMenu}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={t('groupDetail.sortTitle')}
              hitSlop={8}
              style={styles.sortBtn}
            >
              <Text style={styles.listHeaderRight} numberOfLines={1}>{sortLabel(sortBy)}</Text>
              <Feather name="chevron-down" size={14} color={colors.lead} />
            </TouchableOpacity>
          </View>
        </View>
        {searchOpen && (
          <View style={styles.searchWrap}>
            <Feather name="search" size={14} color={colors.lead} />
            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={t('groupDetail.searchPlaceholder')}
              placeholderTextColor={colors.lead}
              autoFocus
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              maxFontSizeMultiplier={2}
              style={styles.searchInput}
            />
            <TouchableOpacity
              onPress={closeSearch}
              accessibilityRole="button"
              accessibilityLabel={t('groupDetail.searchClear')}
              hitSlop={8}
            >
              <Feather name="x" size={16} color={colors.lead} />
            </TouchableOpacity>
          </View>
        )}
        <View style={styles.listRule} />

        {expenses.length === 0 && !loaded ? (
          <View style={styles.listLoading}>
            <ActivityIndicator color={colors.graphite} />
          </View>
        ) : expenses.length === 0 ? (
          <GroupEmptyState
            onAddExpense={() => router.push(addExpenseHref(serverUrl, id))}
            onImport={() => router.push(importHref(serverUrl, id))}
            onAddPeople={
              members.length === 1
                ? () => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/members`)
                : undefined
            }
          />
        ) : visibleExpenses.length === 0 ? (
          <Text style={styles.filterEmpty}>
            {searchQuery.trim()
              ? t('groupDetail.searchEmpty', { query: searchQuery.trim() })
              : t('groupDetail.filterEmpty')}
          </Text>
        ) : (
          visibleExpenses.map((e) => {
            const payerMember = members.find((m) => m.id === e.paid_by_id);
            const youPaid = payerMember?.user_id === user?.id;
            const payerLabel = youPaid
              ? t('groupDetail.youPaid')
              : t('groupDetail.namePaid', { name: shortenMember(payerMember?.name) });
            const splitsCount = e.splits?.length ?? members.length;
            const settled = false;
            // No +/− prefix in the expenses list — the amount shown is the
            // total outlay, not a per-viewer balance delta. Direction belongs
            // in the standings tab. Color stays neutral here; the meta line
            // ("you paid", "Alice paid") carries the who-owes-who signal.
            const display = fmtAmount(String(decimalToMinor(e.amount)), e.currency);
            const amountColor = settled ? colors.lead : colors.graphite;
            const selected = selectedIds.includes(e.id);
            return (
              <TouchableOpacity
                key={e.id}
                style={[styles.row, selected && styles.rowSelected]}
                onPress={() => {
                  if (selectMode) {
                    toggleSelect(e.id);
                    return;
                  }
                  router.push({
                    pathname: '/expenses/[server]/[id]',
                    params: { server: encodeURIComponent(serverUrl), id: e.id, groupId: id },
                  });
                }}
                onLongPress={() => {
                  if (!selectMode) enterSelect(e.id);
                }}
                delayLongPress={300}
                activeOpacity={0.7}
              >
                {selectMode && (
                  <View style={[styles.selectBox, selected && styles.selectBoxOn]}>
                    {selected && <Feather name="check" size={13} color={colors.paper} />}
                  </View>
                )}
                <View style={styles.rowLeft}>
                  <Text style={[styles.rowTitle, settled && styles.rowTitleSettled]}>{e.title}</Text>
                  <Text style={styles.rowMeta}>
                    {payerLabel} · {t('groupDetail.splitWays', { count: splitsCount })}
                    {e.expense_date ? ` · ${formatDate(e.expense_date)}` : ''}
                  </Text>
                </View>
                <MoneyText
                  value={display}
                  style={[styles.rowAmount, { color: amountColor }]}
                />
              </TouchableOpacity>
            );
          })
        )}
        {loadingMore && (
          <View style={styles.listLoading}>
            <ActivityIndicator color={colors.graphite} />
          </View>
        )}
          </>
        )}
        <View style={{ height: 80 }} />
        </ContentContainer>
      </ScrollView>

      <View style={[styles.ctaBar, { paddingBottom: insets.bottom + 8 }]}>
        {selectMode ? (
          <ContentContainer style={styles.ctaRow}>
            <Button kind="secondary" onPress={exitSelect} style={styles.ctaBtn}>
              {t('common.cancel')}
            </Button>
            <Button
              kind="positive"
              onPress={handleMerge}
              style={styles.ctaBtn}
              disabled={selectedIds.length < 2 || merging}
            >
              {selectedIds.length >= 2
                ? t('groupDetail.merge.actionCount', { count: selectedIds.length })
                : t('groupDetail.merge.action')}
            </Button>
          </ContentContainer>
        ) : (
          <ContentContainer style={styles.ctaRow}>
          <Button
            kind="secondary"
            onPress={() => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/add-expense`)}
            style={styles.ctaBtn}
          >
            {t('groupDetail.addExpense')}
          </Button>
          <Button
            kind="positive"
            onPress={() => router.push(`/groups/${encodeURIComponent(serverUrl)}/${id}/settle`)}
            style={styles.ctaBtn}
            disabled={balances.length === 0 || balances.every((b) => decimalToMinor(b.net_balance) === 0)}
          >
            {t('groupDetail.settle')}
          </Button>
          </ContentContainer>
        )}
      </View>
      <ActionSheet
        visible={sortMenuOpen}
        onClose={() => setSortMenuOpen(false)}
        title={t('groupDetail.sortTitle')}
        options={sortOptions}
      />
      <ActionSheet
        visible={filterMenuOpen}
        onClose={() => setFilterMenuOpen(false)}
        title={t('groupDetail.filterTitle')}
        options={filterOptions}
      />
      <Modal
        visible={infoOpen}
        transparent
        animationType="fade"
        onRequestClose={closeInfo}
      >
        <Pressable style={styles.infoBackdrop} onPress={closeInfo}>
          <Pressable style={styles.infoCard} onPress={(e) => e.stopPropagation()}>
            <View style={styles.infoHeader}>
              <Text style={styles.infoTitle} numberOfLines={1}>
                {group?.name ?? t('common.dash')}
              </Text>
              <TouchableOpacity
                onPress={closeInfo}
                hitSlop={8}
                accessibilityLabel={t('common.close')}
              >
                <Feather name="x" size={20} color={colors.graphite} strokeWidth={1.5} />
              </TouchableOpacity>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>{t('groupDetail.infoServerLabel')}</Text>
              <View style={styles.infoValueRow}>
                <Text style={styles.infoValue} numberOfLines={1} ellipsizeMode="middle">
                  {displayHostFor(serverUrl, t('common.mainServerLabel'))}
                </Text>
                {isMainHostedServer(serverUrl) && (
                  <TouchableOpacity
                    onPress={() => {
                      // AppAlert renders inside its own <Modal>, and we're
                      // already inside the info-card <Modal>. Nesting two
                      // makes the alert render behind (and on iOS can wedge
                      // touch handling). Dismiss this card first, then queue
                      // the alert on the next frame so its open animation
                      // doesn't collide with our close animation.
                      closeInfo();
                      requestAnimationFrame(() => {
                        showAlert({
                          title: t('common.mainServerLabel'),
                          message: t('signIn.hosting.charaCloudInfo'),
                          buttons: [{ key: 'ok', label: t('common.ok') }],
                        });
                      });
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.mainServerInfoLabel')}
                  >
                    <Feather
                      name="info"
                      size={14}
                      color={colors.lead}
                      strokeWidth={1.5}
                    />
                  </TouchableOpacity>
                )}
              </View>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>{t('groupDetail.infoCurrencyLabel')}</Text>
              <Text style={styles.infoValue}>{group?.currency ?? t('common.dash')}</Text>
            </View>
            <View style={styles.infoRow}>
              <Text style={styles.infoLabel}>{t('groupDetail.infoMembersLabel')}</Text>
              <Text style={styles.infoValue}>{members.length}</Text>
            </View>
            {group?.created_at && (
              <View style={styles.infoRow}>
                <Text style={styles.infoLabel}>{t('groupDetail.infoCreatedLabel')}</Text>
                <Text style={styles.infoValue}>{formatDate(new Date(group.created_at))}</Text>
              </View>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.paper },
  scroll: { flex: 1 },
  topLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 1,
    minWidth: 0,
  },
  serverChip: {
    fontFamily: fontMono,
    fontSize: fontSize.bodyS,
    color: colors.lead,
    letterSpacing: 0.2,
    // Cap so a long hostname can't push the wordmark off-centre.
    maxWidth: 140,
    flexShrink: 1,
  },
  titleChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingHorizontal: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  membersChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    paddingLeft: 6,
    paddingRight: 4,
    borderRadius: 999,
    backgroundColor: colors.bone,
  },
  titleChipText: {
    fontFamily: fontBodyMedium,
    fontSize: fontSize.bodyL,
    color: colors.graphite,
    letterSpacing: -0.3,
    maxWidth: 180,
    flexShrink: 1,
  },
  heroRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.s3,
  },
  heroBalanceCol: {
    flexShrink: 1,
  },
  infoBackdrop: {
    flex: 1,
    backgroundColor: colors.scrim,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: spacing.s4,
  },
  infoCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.paper,
    borderRadius: 16,
    borderWidth: 1.5,
    borderColor: colors.graphite,
    padding: spacing.s4,
    gap: spacing.s2,
  },
  infoHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.s2,
    marginBottom: spacing.s2,
  },
  infoTitle: {
    flexShrink: 1,
    fontFamily: fontDisplay,
    fontSize: fontSize.displayS,
    lineHeight: 26,
    letterSpacing: -0.5,
    color: colors.graphite,
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.s3,
    paddingVertical: 4,
  },
  infoLabel: {
    fontFamily: fontMono,
    fontSize: fontSize.caption,
    color: colors.lead,
    letterSpacing: 0.3,
  },
  infoValue: {
    flexShrink: 1,
    textAlign: 'right',
    fontFamily: fontBodyMedium,
    fontSize: fontSize.bodyS,
    color: colors.graphite,
  },
  infoValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  hero: {
    paddingHorizontal: spacing.s5,
    paddingTop: spacing.s5,
    paddingBottom: spacing.s4,
  },
  heroTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.s3,
    marginBottom: spacing.s3,
  },
  heroTitleWrap: {
    flex: 1,
    flexShrink: 1,
  },
  heroEyebrow: {
    fontFamily: fontMono,
    fontSize: fontSize.bodyS,
    color: colors.lead,
    letterSpacing: 0.3,
    marginBottom: 2,
  },
  heroTitle: {
    fontFamily: fontDisplay,
    fontSize: fontSize.displayM,
    lineHeight: 36,
    letterSpacing: -0.5,
    color: colors.graphite,
  },
  heroBalanceRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.s3,
  },
  heroBalanceLabel: {
    fontFamily: fontMono,
    fontSize: fontSize.bodyS,
    color: colors.lead,
    letterSpacing: 0.3,
  },
  heroBalance: {
    fontFamily: fontMono,
    fontSize: fontSize.displayL,
    letterSpacing: -0.8,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
  },
  // Settled state takes the slot the big number would occupy. Same size,
  // graphite for contrast (moss-on-paper was unreadable).
  heroSettled: {
    fontFamily: fontDisplay,
    fontSize: fontSize.displayL,
    letterSpacing: -0.8,
    color: colors.graphite,
    includeFontPadding: false,
  },
  tabBar: {
    paddingTop: spacing.s4,
    paddingBottom: spacing.s2,
    backgroundColor: colors.paper,
  },
  tabRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.s5,
    gap: 6,
  },
  tab: {
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.ruleSoft,
    backgroundColor: 'transparent',
  },
  tabActive: {
    backgroundColor: colors.graphite,
    borderColor: colors.graphite,
  },
  tabLabel: {
    fontFamily: fontBodyMedium,
    fontSize: fontSize.body,
    color: colors.lead,
    letterSpacing: -0.2,
  },
  tabLabelActive: {
    color: colors.paper,
  },
  standingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: spacing.s5,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.ruleSoft,
  },
  standingLeft: { flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 },
  standingTextWrap: { flex: 1, flexShrink: 1 },
  avatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: colors.paper,
    borderWidth: 1,
    borderColor: colors.ruleSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    fontFamily: fontMonoMedium,
    fontSize: fontSize.caption,
    color: colors.graphite,
  },
  memberCard: {
    marginHorizontal: spacing.s4,
    marginTop: spacing.s2,
    borderRadius: 10,
    backgroundColor: colors.bone,
    overflow: 'hidden',
  },
  memberCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.s3,
    paddingHorizontal: spacing.s4,
    gap: spacing.s3,
  },
  memberCardHeaderRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s2,
  },
  totalsCol: { alignItems: 'flex-end' },
  memberCardTotal: {
    fontFamily: fontMonoMedium,
    fontSize: fontSize.bodyL,
    color: colors.graphite,
    fontVariant: ['tabular-nums'],
  },
  totalEntry: { alignItems: 'flex-end' },
  memberCardBody: {
    borderTopWidth: 1,
    borderTopColor: colors.ruleSoft,
    paddingHorizontal: spacing.s4,
    paddingVertical: spacing.s2,
  },
  memberExpenseRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.s3,
    gap: spacing.s3,
    borderBottomWidth: 1,
    borderBottomColor: colors.ruleSoft,
  },
  memberExpenseIcon: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.paper,
    alignItems: 'center',
    justifyContent: 'center',
  },
  memberExpenseText: { flex: 1, minWidth: 0 },
  memberExpenseAmount: {
    fontFamily: fontMonoMedium,
    fontSize: fontSize.bodyL,
    color: colors.graphite,
    fontVariant: ['tabular-nums'],
  },
  listHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    rowGap: spacing.s1,
    paddingHorizontal: spacing.s5,
    paddingTop: spacing.s3,
    paddingBottom: 6,
  },
  sectionGap: {
    marginTop: spacing.s5,
  },
  listHeaderLabel: {
    fontFamily: fontMono,
    fontSize: fontSize.bodyS,
    color: colors.lead,
    flexShrink: 1,
  },
  listHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 1,
    // Actions can be the only thing on a wrapped second line — anchor
    // them to the right edge like the sort chip currently is, instead of
    // drifting to wherever wrap leaves them.
    justifyContent: 'flex-end',
    minWidth: 0,
  },
  listHeaderRight: {
    fontFamily: fontMono,
    fontSize: fontSize.bodyS,
    color: colors.lead,
  },
  listLoading: {
    paddingVertical: spacing.s7,
    alignItems: 'center',
  },
  filterEmpty: {
    fontFamily: fontBody,
    fontSize: fontSize.bodyS,
    color: colors.lead,
    textAlign: 'center',
    paddingVertical: spacing.s6,
    paddingHorizontal: spacing.s5,
  },
  sortBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: colors.bone,
    // Never shrinks: the sort chip's own label is one of a handful of
    // known-short i18n strings, so it never needs to give up space. The
    // filter chip below is the one with unbounded-length content (a
    // member's display name) and cedes space to this one instead.
    flexShrink: 0,
  },
  filterBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    backgroundColor: colors.bone,
    // Shrinks first, down to fitting just the icon + a sliver of label —
    // the label itself truncates with an ellipsis (see filterLabel).
    flexShrink: 1,
    minWidth: 0,
  },
  filterLabel: {
    flexShrink: 1,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.s2,
    marginHorizontal: spacing.s4,
    marginBottom: spacing.s2,
    paddingHorizontal: spacing.s3,
    borderRadius: 10,
    backgroundColor: colors.bone,
  },
  searchInput: {
    flex: 1,
    fontFamily: fontBody,
    fontSize: fontSize.body,
    color: colors.graphite,
    paddingVertical: spacing.s3,
  },
  listRule: {
    height: 1,
    backgroundColor: colors.ruleSoft,
    marginHorizontal: spacing.s5,
    marginBottom: spacing.s1,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.s4,
    paddingHorizontal: spacing.s4,
    backgroundColor: colors.bone,
    borderRadius: 10,
    marginHorizontal: spacing.s4,
    marginTop: spacing.s2,
  },
  rowSelected: {
    borderWidth: 1.5,
    borderColor: colors.graphite,
    paddingHorizontal: spacing.s4 - 1.5,
    paddingVertical: spacing.s4 - 1.5,
  },
  selectBox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: colors.lead,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  selectBoxOn: { backgroundColor: colors.graphite, borderColor: colors.graphite },
  rowLeft: { flex: 1, marginRight: 12 },
  rowTitle: {
    fontFamily: fontDisplay,
    fontSize: fontSize.displayS,
    letterSpacing: -0.3,
    color: colors.graphite,
  },
  rowTitleSettled: {
    textDecorationLine: 'line-through',
    color: colors.lead,
  },
  rowMeta: {
    fontFamily: fontBody,
    fontSize: fontSize.bodyS,
    color: colors.lead,
    marginTop: 3,
  },
  rowAmount: {
    fontFamily: fontMono,
    fontSize: fontSize.displayS,
    letterSpacing: -0.3,
    fontVariant: ['tabular-nums'],
  },
  ctaBar: {
    paddingTop: spacing.s3,
    borderTopWidth: 1.5,
    borderTopColor: colors.graphite,
    backgroundColor: colors.paper,
  },
  ctaRow: {
    flexDirection: 'row',
    gap: spacing.s2,
    paddingHorizontal: spacing.s5,
  },
  ctaBtn: { flex: 1 },
}));
