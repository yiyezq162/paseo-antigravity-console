import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, type RefObject } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { AccountSummary, QuotaBucket, QuotaGroup } from "../shared/contracts";
import { percent, relative, upper } from "./format";
import { displayLabel } from "./labels";
import { antigravityLogoSvg } from "./logo";
import {
  accountStatusBadgeKey,
  classifyAccountError,
  isRegionLimited,
  messages,
} from "./messages";
import { font, mono, radius, remainingTone, space, tabular, tint, toneColor, type Colors, type Tone } from "./theme";
import { Avatar, Badge, Bar, Button, Callout, Card, Divider, hueFor, IconButton, Muted } from "./ui";
import { subscribeWebMenuDismiss } from "./web";

export type CardAction =
  | "refresh"
  | "rename"
  | "makeDefault"
  | "moveUp"
  | "moveDown"
  | "toggleFallback"
  | "clearCooldown"
  | "verifyIsolation"
  | "orchestratorOverride"
  | "recoverFiles"
  | "manageAgents"
  | "signIn"
  | "signOut"
  | "remove";

function statusTone(account: AccountSummary): Tone {
  if (!account.usable) return "warning";
  switch (account.status) {
    case "signed-in":
      return "success";
    case "limited":
      return "warning";
    case "banned":
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function StatusDetailBlock({
  colors,
  detail,
  borderColor,
}: {
  colors: Colors;
  detail: string;
  borderColor: string;
}) {
  return (
    <View
      style={{
        marginTop: space.xs,
        paddingTop: space.xs + 2,
        borderTopWidth: 1,
        borderTopColor: borderColor,
      }}
    >
      <Text
        selectable
        style={{
          fontFamily: mono,
          fontSize: 11,
          lineHeight: 16,
          color: tint(colors.foregroundMuted, 0.85),
        }}
      >
        {detail}
      </Text>
    </View>
  );
}

type KnownWindow = "weekly" | "5h" | "daily" | "monthly";

function windowName(bucket: QuotaBucket, siblings: readonly QuotaBucket[], named: (key: KnownWindow) => string): string {
  const key = bucket.window.trim().toLowerCase();
  const known = key === "weekly" || key === "5h" || key === "daily" || key === "monthly";
  const base = known ? named(key) : bucket.window;
  // Two buckets with the same period in one group (rare): tell them apart by name.
  const same = siblings.filter((other) => other.window.trim().toLowerCase() === key).length;
  return same > 1 ? `${base} · ${bucket.name}` : base;
}

function Meter({
  colors,
  bucket,
  label,
  now,
  locale,
}: {
  colors: Colors;
  bucket: QuotaBucket | null;
  label: string;
  now: number;
  locale: string;
}) {
  const { t } = useTranslation(messages);
  // An empty slot keeps a lone meter at half width, so groups line up across cards.
  if (!bucket) return <View style={{ flex: 1 }} />;
  const fraction = bucket.remainingFraction;
  const tone = bucket.disabled ? "neutral" : remainingTone(fraction);
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
        <Text numberOfLines={1} style={{ ...font.small, color: colors.foregroundMuted, flex: 1 }}>
          {label}
        </Text>
        <Text
          style={{
            ...font.small,
            ...tabular,
            fontWeight: "600",
            color: bucket.disabled
              ? colors.foregroundMuted
              : tone === "warning" || tone === "danger"
                ? toneColor(colors, tone)
                : colors.foreground,
          }}
        >
          {bucket.disabled ? t("off") : fraction === null ? "—" : percent(fraction, locale)}
        </Text>
      </View>
      <Bar colors={colors} fraction={bucket.disabled ? 0 : (fraction ?? 0)} tone={tone} height={5} />
      {/* Always one line tall, so cards with and without reset times line up. */}
      <Text numberOfLines={1} style={{ ...font.caption, color: colors.foregroundMuted }}>
        {bucket.resetTime && !bucket.disabled ? t("resets", { time: relative(bucket.resetTime, now, locale) }) : "\u00a0"}
      </Text>
    </View>
  );
}

function QuotaGroupView({
  colors,
  group,
  now,
  locale,
  compact,
}: {
  colors: Colors;
  group: QuotaGroup;
  now: number;
  locale: string;
  compact: boolean;
}) {
  const { t: translate } = useTranslation(messages);
  const t = (key: KnownWindow) => translate(`window.${key}`);
  // Two meters per row: the usual pair is weekly and 5-hour.
  const rows: Array<[QuotaBucket, QuotaBucket | null]> = [];
  for (let index = 0; index < group.buckets.length; index += 2) {
    rows.push([group.buckets[index]!, group.buckets[index + 1] ?? null]);
  }
  return (
    <View style={{ gap: space.sm }}>
      <Text numberOfLines={1} style={{ ...font.overline, color: colors.foregroundMuted }}>
        {upper(group.name, locale)}
      </Text>
      {rows.map(([left, right]) => (
        <View key={left.id} style={{ flexDirection: "row", gap: compact ? space.lg : space.xl }}>
          <Meter colors={colors} bucket={left} label={windowName(left, group.buckets, t)} now={now} locale={locale} />
          <Meter colors={colors} bucket={right} label={right ? windowName(right, group.buckets, t) : ""} now={now} locale={locale} />
        </View>
      ))}
    </View>
  );
}

function Menu({
  colors,
  title,
  useModal,
  menuRef,
  items,
  onClose,
  onSelect,
}: {
  colors: Colors;
  title: string;
  useModal: boolean;
  menuRef?: RefObject<View | null>;
  items: Array<{ id: CardAction; label: string; icon: string; danger?: boolean }>;
  onClose(): void;
  onSelect(action: CardAction): void;
}) {
  if (useModal) {
    return (
      <Modal open title={title} onOpenChange={(open) => { if (!open) onClose(); }}>
        <Modal.Content>
          <View style={{ gap: 2 }}>
            {items.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="menuitem"
                onPress={() => onSelect(item.id)}
                style={(state) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  paddingHorizontal: space.md,
                  minHeight: 42,
                  borderRadius: radius.md,
                  backgroundColor: state.pressed ? tint(colors.foreground, 0.08) : "transparent",
                })}
              >
                <Icon name={item.icon} size={17} color={item.danger ? colors.statusDanger : colors.foregroundMuted} />
                <Text style={{ ...font.body, color: item.danger ? colors.statusDanger : colors.foreground, flex: 1 }}>
                  {item.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </Modal.Content>
      </Modal>
    );
  }
  return (
    <View
      ref={menuRef}
      collapsable={false}
      style={{ position: "absolute", top: 44, right: space.md, minWidth: 220, zIndex: 20 }}
    >
      <Card colors={colors} elevated style={{ padding: space.xs, backgroundColor: colors.surface0 }}>
        {items.map((item) => (
          <Pressable
            key={item.id}
            accessibilityRole="menuitem"
            onPress={() => onSelect(item.id)}
            style={(state) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm + 2,
              paddingHorizontal: space.md,
              height: 34,
              borderRadius: radius.sm,
              backgroundColor:
                state.pressed || (state as { hovered?: boolean }).hovered ? tint(colors.foreground, 0.07) : "transparent",
            })}
          >
            <Icon name={item.icon} size={15} color={item.danger ? colors.statusDanger : colors.foregroundMuted} />
            <Text style={{ ...font.small, color: item.danger ? colors.statusDanger : colors.foreground }}>{item.label}</Text>
          </Pressable>
        ))}
      </Card>
    </View>
  );
}

export function AccountCard({
  account,
  colors,
  count,
  now,
  busy,
  compact,
  isLastUsedMode = false,
  canMoveUp,
  canMoveDown,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  onAction,
}: {
  account: AccountSummary;
  colors: Colors;
  count: number | undefined;
  now: number;
  busy: CardAction | null;
  compact: boolean;
  isLastUsedMode?: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  menuOpen: boolean;
  onToggleMenu(): void;
  onCloseMenu?: () => void;
  onAction(action: CardAction): void;
}) {
  const { t, locale } = useTranslation(messages);
  const triggerRef = useRef<View>(null);
  const menuRef = useRef<View>(null);
  const closeMenu = onCloseMenu ?? onToggleMenu;
  const closeMenuRef = useRef(closeMenu);
  closeMenuRef.current = closeMenu;
  const isProfile = account.kind === "profile";
  const signedIn = account.status === "signed-in";
  const regionLimited = isRegionLimited(account);
  const errorKind = account.usable && account.status === "error" ? classifyAccountError(account.statusDetail) : null;
  const tone = statusTone(account);
  const statusLabel = t(accountStatusBadgeKey(account));
  const name = displayLabel(account.label, t, account.kind);
  const justChecked = account.checkedAt !== null && now - Date.parse(account.checkedAt) < 45_000;
  const activeCooldowns = account.cooldowns.filter((item) => Date.parse(item.until) > now);

  const menuItems: Array<{ id: CardAction; label: string; icon: string; danger?: boolean }> = [
    { id: "rename", label: t("action.rename"), icon: "PenLine" },
  ];
  if ((!account.isDefaultForNewAgents || isLastUsedMode) && account.usable && account.status !== "banned") {
    menuItems.push({ id: "makeDefault", label: t("action.makeDefault"), icon: "Star" });
  }
  if (canMoveUp) menuItems.push({ id: "moveUp", label: t("action.moveUp"), icon: "ArrowUp" });
  if (canMoveDown) menuItems.push({ id: "moveDown", label: t("action.moveDown"), icon: "ArrowDown" });
  menuItems.push({
    id: "toggleFallback",
    label: account.fallbackEnabled ? t("action.disableFallback") : t("action.enableFallback"),
    icon: account.fallbackEnabled ? "ShieldOff" : "ShieldCheck",
  });
  if (activeCooldowns.length > 0) {
    menuItems.push({ id: "clearCooldown", label: t("action.clearCooldown"), icon: "Play" });
  }
  if (count !== undefined && count > 0) {
    menuItems.push({ id: "manageAgents", label: t("action.manageAgents"), icon: "Bot" });
  }
  if (isProfile) {
    if (!account.usable) {
      menuItems.push({ id: "verifyIsolation", label: t("action.verifyIsolation"), icon: "ShieldCheck" });
    }
    menuItems.push({ id: "orchestratorOverride", label: t("action.orchestratorOverride"), icon: "Workflow" });
    menuItems.push({ id: "recoverFiles", label: t("action.recoverFiles"), icon: "FolderInput" });
    if (signedIn || account.status === "limited" || account.status === "banned" || !account.usable) {
      menuItems.push({
        id: "signIn",
        label: t(account.status === "signed-out" ? "action.signIn" : "action.signInAgain"),
        icon: "LogIn",
      });
    }
    if (account.status !== "signed-out") menuItems.push({ id: "signOut", label: t("action.signOut"), icon: "LogOut" });
    menuItems.push({ id: "remove", label: t("action.remove"), icon: "Trash2", danger: true });
  }

  const useModalMenu = compact || Platform.OS !== "web";

  useEffect(() => {
    if (!menuOpen || useModalMenu) return;
    return subscribeWebMenuDismiss({
      getContainedNodes: () => [menuRef.current, triggerRef.current],
      onDismiss: () => closeMenuRef.current(),
    });
  }, [menuOpen, useModalMenu]);

  return (
    <Card colors={colors} style={{ flexGrow: 1, zIndex: menuOpen && !useModalMenu ? 30 : 0, overflow: "visible" }}>
      <View style={{ flexGrow: 1, padding: space.lg, gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <Avatar
            colors={colors}
            label={name}
            logo={isProfile ? undefined : antigravityLogoSvg(`card-${account.id}`)}
            hue={isProfile ? hueFor(account.id) : undefined}
          />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, height: 24 }}>
              <Text numberOfLines={1} style={{ ...font.heading, color: colors.foreground, flexShrink: 1 }}>
                {name}
              </Text>
              {account.isDefaultForNewAgents ? (
                <Badge colors={colors} label={t("badgeDefault")} tone="accent" icon="Star" />
              ) : null}
            </View>
            <Text numberOfLines={1} selectable style={{ ...font.small, color: colors.foregroundMuted }}>
              {(isProfile && account.status === "signed-out" ? null : account.email) ?? t(`kind.${account.kind}`)}
            </Text>
          </View>
          <View ref={triggerRef} collapsable={false}>
            <IconButton colors={colors} icon="Ellipsis" label={t("action.more")} active={menuOpen} onPress={onToggleMenu} />
          </View>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          <Badge colors={colors} label={statusLabel} tone={tone} dot />
          {account.plan ? <Badge colors={colors} label={account.plan} icon="Sparkles" /> : null}
          <Badge colors={colors} label={t(`kind.${account.kind}`)} icon={isProfile ? "UserRound" : "KeyRound"} />
          {!account.fallbackEnabled ? <Badge colors={colors} label={t("badgeNoFallback")} icon="ShieldOff" /> : null}
          {account.orchestratorOverride ? (
            <Pressable accessibilityRole="button" onPress={() => onAction("orchestratorOverride")}>
              <Badge colors={colors} label={t("badgeCustomOrchestrator")} tone="accent" icon="Workflow" />
            </Pressable>
          ) : null}
          {count !== undefined ? (
            <Pressable
              accessibilityRole="button"
              disabled={count === 0}
              onPress={() => onAction("manageAgents")}
            >
              <Badge colors={colors} label={t("agents", { count })} tone={count > 0 ? "accent" : "neutral"} icon="Bot" />
            </Pressable>
          ) : null}
        </View>

        {activeCooldowns.length > 0 ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="Clock"
            title={activeCooldowns
              .map((entry) =>
                t("badgeCooldown", {
                  pool: t(`cooldownPool.${entry.pool}`),
                  time: relative(entry.until, now, locale),
                }),
              )
              .join(" · ")}
            action={
              <Button
                colors={colors}
                size="sm"
                variant="secondary"
                icon="Play"
                label={t("clearCooldown")}
                loading={busy === "clearCooldown"}
                disabled={busy !== null}
                onPress={() => onAction("clearCooldown")}
              />
            }
          />
        ) : null}

        {!account.usable ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="ShieldAlert"
            title={t("callout.unusableTitle")}
            action={
              isProfile ? (
                <Button
                  colors={colors}
                  size="sm"
                  variant="secondary"
                  icon="ShieldCheck"
                  label={t("action.verifyIsolation")}
                  loading={busy === "verifyIsolation"}
                  disabled={busy !== null}
                  onPress={() => onAction("verifyIsolation")}
                />
              ) : undefined
            }
          >
            {account.statusDetail ? <Muted colors={colors}>{account.statusDetail}</Muted> : null}
          </Callout>
        ) : account.status === "signed-out" ? (
          <Callout
            colors={colors}
            tone="neutral"
            icon="LogIn"
            title={t("callout.signedOutTitle")}
            action={
              isProfile ? (
                <Button colors={colors} variant="primary" size="sm" icon="LogIn" label={t("action.signIn")} onPress={() => onAction("signIn")} />
              ) : undefined
            }
          >
            {isProfile ? null : <Muted colors={colors}>{t("callout.systemSignedOutBody")}</Muted>}
          </Callout>
        ) : account.status === "limited" ? (
          <Callout
            colors={colors}
            tone="warning"
            icon="TriangleAlert"
            title={t(regionLimited ? "callout.limitedRegionTitle" : "callout.limitedTitle")}
          >
            <Text style={{ ...font.small, lineHeight: 19, color: tint(colors.foreground, 0.84) }}>
              {t(regionLimited ? "callout.limitedRegionHint" : "callout.limitedHint")}
            </Text>
            {account.statusDetail ? (
              <StatusDetailBlock
                colors={colors}
                detail={account.statusDetail}
                borderColor={tint(colors.statusWarning, 0.18)}
              />
            ) : null}
          </Callout>
        ) : account.status === "banned" ? (
          <Callout colors={colors} tone="danger" icon="ShieldAlert" title={t("callout.bannedTitle")}>
            <Text style={{ ...font.small, lineHeight: 19, color: tint(colors.foreground, 0.84) }}>
              {t("callout.bannedHint")}
            </Text>
            {account.statusDetail ? (
              <StatusDetailBlock
                colors={colors}
                detail={account.statusDetail}
                borderColor={tint(colors.statusDanger, 0.18)}
              />
            ) : null}
          </Callout>
        ) : account.status === "error" ? (
          <Callout
            colors={colors}
            tone="danger"
            icon="CircleAlert"
            title={errorKind ? t(`errorKind.${errorKind}.title`) : t("callout.errorTitle")}
          >
            {errorKind ? (
              <Text style={{ ...font.small, lineHeight: 19, color: tint(colors.foreground, 0.84) }}>
                {t(`errorKind.${errorKind}.hint`)}
              </Text>
            ) : null}
            {account.statusDetail ? (
              errorKind ? (
                <StatusDetailBlock
                  colors={colors}
                  detail={account.statusDetail}
                  borderColor={tint(colors.statusDanger, 0.18)}
                />
              ) : (
                <Text selectable style={{ ...font.small, color: colors.foregroundMuted }}>
                  {account.statusDetail}
                </Text>
              )
            ) : null}
          </Callout>
        ) : null}

        {signedIn && account.quota ? (
          <>
            <Divider colors={colors} />
            {account.quota.length === 0 ? (
              <Muted colors={colors}>{t("noQuota")}</Muted>
            ) : (
              <View style={{ gap: space.lg }}>
                {account.quota.map((group) => (
                  <QuotaGroupView key={group.name} colors={colors} group={group} now={now} locale={locale} compact={compact} />
                ))}
              </View>
            )}
          </>
        ) : null}

        {/* Auto margin pins the footer to the bottom of an equal-height card without an extra gap. */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginTop: "auto", paddingTop: space.xs }}>
          <View style={{ flex: 1 }}>
            <Muted colors={colors} small>
              {justChecked
                ? t("checkedJustNow")
                : account.checkedAt
                  ? t("checked", { time: relative(account.checkedAt, now, locale) })
                  : t("neverChecked")}
            </Muted>
          </View>
          <IconButton
            colors={colors}
            icon="RefreshCw"
            label={t("action.refresh")}
            loading={busy === "refresh"}
            disabled={busy !== null}
            onPress={() => onAction("refresh")}
          />
        </View>
      </View>
      {menuOpen ? (
        <Menu
          colors={colors}
          title={name}
          useModal={useModalMenu}
          menuRef={menuRef}
          items={menuItems}
          onClose={closeMenu}
          onSelect={onAction}
        />
      ) : null}
    </Card>
  );
}
