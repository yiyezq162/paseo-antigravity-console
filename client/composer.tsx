import { useComposer, useTranslation, type PluginComposer } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { ACCOUNT_METADATA_KEY, isAntigravityProvider } from "../shared/contracts";
import { displayLabel } from "./labels";
import { accountStatusBadgeKey, isAccountUnavailable, messages } from "./messages";
import { useAccounts } from "./useAccounts";

function DraftAccount({ composer }: { composer: PluginComposer }) {
  const { data } = useAccounts();
  const { t } = useTranslation(messages);
  if (!data) return null;
  const selected = composer.agent.metadata[ACCOUNT_METADATA_KEY];
  const activeValue = typeof selected === "string" ? selected : data.effectiveDefaultAccountId;
  // Offer usable accounts that are not signed out or banned (keep the currently selected one visible if already picked).
  const selectable = data.accounts.filter(
    (account) => !isAccountUnavailable(account) || (account.usable && account.id === activeValue),
  );
  const fallbackCandidates = data.accounts.filter((account) => account.usable && account.status !== "banned");
  const candidates =
    selectable.length > 0
      ? selectable
      : fallbackCandidates.length > 0
        ? fallbackCandidates
        : data.accounts.filter((account) => account.usable);
  const options = candidates.map((account) => {
    const email = account.kind === "profile" && account.status === "signed-out" ? null : account.email;
    return {
      value: account.id,
      label: displayLabel(account.label, t, account.kind),
      description: t("composerDescription", {
        detail: [email ?? t(`kind.${account.kind}`), account.plan].filter(Boolean).join(" · "),
        status: t(accountStatusBadgeKey(account)),
      }),
    };
  });
  return (
    <Select
      title={t("account")}
      icon="UserRound"
      value={activeValue}
      options={options}
      // An explicit "default" keeps the system sign-in even when another account is the default.
      onValueChange={({ value }) => composer.setMetadata({ [ACCOUNT_METADATA_KEY]: value })}
    />
  );
}

/** Account picker for drafts and the New workspace composer; running agents use the pill. */
export function ComposerAccount() {
  const composer = useComposer();
  if (composer.context === "agent" || !isAntigravityProvider(composer.agent.provider)) return null;
  return <DraftAccount composer={composer} />;
}
