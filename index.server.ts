import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelSignInRpc,
  clearCooldownRpc,
  contextUsageRpc,
  createAccountRpc,
  getOrchestratorRpc,
  getPricingRpc,
  listAccountsRpc,
  listSubagentsRpc,
  migrateAccountAgentsRpc,
  moveAccountRpc,
  recoverSavedFilesRpc,
  refreshAccountsRpc,
  removeAccountRpc,
  renameAccountRpc,
  savedFilesRpc,
  setAccountOptionsRpc,
  setDefaultAccountRpc,
  setFallbackRpc,
  setOrchestratorRpc,
  setPricingRpc,
  signOutAccountRpc,
  startSignInRpc,
  subagentArtifactRpc,
  subagentCountsRpc,
  subagentDetailRpc,
  submitSignInRpc,
  switchAgentAccountRpc,
  usageDailyRpc,
  usageStatsRpc,
  verifyAccountIsolationRpc,
  watchAccountsSubscription,
} from "./shared/contracts";
import { AccountService } from "./server/accounts";
import { ContextReader } from "./server/context";
import { FallbackController } from "./server/fallback";
import { PendingSwitches, migrateAccountAgents, registerHooks, switchAgentAccount, verifyActiveAgentIsolation } from "./server/hooks";
import { OrchestratorSettings } from "./server/orchestrator";
import { PricingStore } from "./server/pricing";
import { UsageStatsReader } from "./server/stats";
import { SubagentReader } from "./server/subagents";
import { createUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  const service = new AccountService();
  const activeAccounts = new Map<string, string>();
  const pending = new PendingSwitches();
  const context = new ContextReader();
  const stats = new UsageStatsReader();
  const pricing = new PricingStore();
  const subagents = new SubagentReader(context);
  const orchestrator = new OrchestratorSettings(service);
  const fallback = new FallbackController(service, pending, orchestrator);
  const ready = Promise.all([service.init(), pricing.load(), fallback.load()]).then(() => undefined);

  // Warm the active account's cache only when it is missing or stale.
  const warmup = setTimeout(() => {
    void ready.then(async () => {
      const state = await service.state();
      const account = state.accounts.find(({ id }) => id === state.effectiveDefaultAccountId);
      if (!account?.checkedAt || Date.now() - Date.parse(account.checkedAt) > 10 * 60_000) {
        await service.refreshOne(state.effectiveDefaultAccountId);
      }
    }).catch((error: unknown) => {
      console.error("antigravity-accounts: initial refresh failed", error);
    });
  }, 3000);

  // Keep quota fresh for the sidebar: the default account often, every account now and then.
  const quotaTimer = setInterval(() => {
    void ready
      .then(async () => {
        await service.refreshOne(service.effectiveDefaultAccountId());
      })
      .catch(() => undefined);
  }, 8 * 60_000);
  const sweepTimer = setInterval(() => {
    void ready
      .then(async () => {
        await verifyActiveAgentIsolation(service, activeAccounts).catch((error: unknown) => {
          console.error("antigravity-accounts: periodic keychain isolation check failed", error);
        });
        await service.refreshAll({ background: true });
      })
      .catch(() => undefined);
  }, 45 * 60_000);

  const removers = registerHooks(server, service, pending, fallback, {
    onConversationAccount: (conversationId, accountId) => stats.recordConversationAccount(conversationId, accountId),
    onAgentArchived: (agentId) => {
      context.forget(agentId);
      subagents.forget(agentId);
    },
  }, activeAccounts);
  removers.push(fallback.register(server));
  removers.push(...orchestrator.register(server));
  server.registerUsageSource(createUsageSource(service));

  server.handle(listAccountsRpc, async ({ refresh }) => {
    await ready;
    if (refresh) await service.refreshAll({ forcePlan: true });
    return service.state();
  });

  server.handle(refreshAccountsRpc, async ({ accountId }) => {
    await ready;
    if (accountId) {
      service.requireAccount(accountId);
      await service.refreshOne(accountId, { forcePlan: true });
      orchestrator.invalidateAccount(accountId);
    } else {
      await service.refreshAll({ forcePlan: true });
    }
    return service.state();
  });

  server.handle(verifyAccountIsolationRpc, async ({ accountId }) => {
    await ready;
    await service.reverifyProfile(accountId);
    fallback.clearCooldown(accountId);
    orchestrator.invalidateAccount(accountId);
    return service.state();
  });

  server.handle(createAccountRpc, async ({ label }) => {
    await ready;
    const account = await service.create(label);
    return { account, state: await service.state() };
  });

  server.handle(renameAccountRpc, async ({ accountId, label }) => {
    await ready;
    await service.rename(accountId, label);
    return service.state();
  });

  server.handle(moveAccountRpc, async ({ accountId, direction }) => {
    await ready;
    await service.move(accountId, direction);
    return service.state();
  });

  server.handle(setAccountOptionsRpc, async ({ accountId, fallbackEnabled, orchestratorOverride }) => {
    await ready;
    await service.setAccountOptions(accountId, { fallbackEnabled, orchestratorOverride });
    return service.state();
  });

  server.handle(clearCooldownRpc, async ({ accountId }) => {
    await ready;
    if (accountId) service.requireAccount(accountId);
    fallback.clearCooldown(accountId);
    return service.state();
  });

  server.handle(setFallbackRpc, async (patch) => {
    await ready;
    await service.setFallback(patch);
    return service.state();
  });

  server.handle(setDefaultAccountRpc, async (input) => {
    await ready;
    await service.setDefaultMode(input);
    return service.state();
  });

  server.handle(savedFilesRpc, async ({ accountId }) => {
    await ready;
    return service.savedFiles(accountId);
  });

  server.handle(recoverSavedFilesRpc, async ({ accountId }) => {
    await ready;
    const moved = await service.recoverSavedFiles(accountId);
    return { moved };
  });

  server.handle(removeAccountRpc, async ({ accountId }) => {
    await ready;
    fallback.clearCooldown(accountId);
    orchestrator.invalidateAccount(accountId);
    const moved = await service.remove(accountId);
    return { state: await service.state(), moved };
  });

  server.handle(signOutAccountRpc, async ({ accountId }) => {
    await ready;
    fallback.clearCooldown(accountId);
    orchestrator.invalidateAccount(accountId);
    await service.signOut(accountId);
    return service.state();
  });

  server.handle(startSignInRpc, async ({ accountId }) => {
    await ready;
    return service.startSignIn(accountId);
  });

  server.handle(submitSignInRpc, async ({ loginId, code }) => {
    await ready;
    const accountId = service.signIns.accountOf(loginId);
    await service.submitSignIn(loginId, code);
    if (accountId) {
      fallback.clearCooldown(accountId);
      orchestrator.invalidateAccount(accountId);
    }
    return service.state();
  });

  server.handle(cancelSignInRpc, async ({ loginId }) => {
    service.cancelSignIn(loginId);
    return {};
  });

  server.handle(switchAgentAccountRpc, async (input, { paseo }) => {
    await ready;
    fallback.clearCooldown(input.accountId);
    return switchAgentAccount(paseo, service, pending, { ...input, manual: true });
  });

  server.handle(migrateAccountAgentsRpc, async (input, { paseo }) => {
    await ready;
    fallback.clearCooldown(input.toAccountId);
    return migrateAccountAgents(paseo, service, pending, input);
  });

  server.handle(usageStatsRpc, async (filter) => {
    await ready;
    return stats.summary(filter, (id) => service.labelOf(id), pricing.snapshot());
  });

  server.handle(usageDailyRpc, async (filter) => {
    await ready;
    return stats.daily(filter, pricing.snapshot());
  });

  server.handle(getPricingRpc, async () => {
    await ready;
    const seen = await stats.seenPricingModels().catch(() => new Map<string, string>());
    return pricing.state(seen);
  });

  server.handle(setPricingRpc, async (input) => {
    await ready;
    await pricing.update(input);
    const seen = await stats.seenPricingModels().catch(() => new Map<string, string>());
    return pricing.state(seen);
  });

  server.handle(contextUsageRpc, async ({ agentIds }, { paseo }) => context.usage(paseo, agentIds));

  server.handle(listSubagentsRpc, async ({ agentId }, { paseo }) => subagents.list(paseo, agentId));

  server.handle(subagentCountsRpc, async ({ agentIds }, { paseo }) => ({
    counts: await subagents.counts(paseo, agentIds),
  }));

  server.handle(subagentDetailRpc, async ({ agentId, subagentId }, { paseo }) =>
    subagents.detail(paseo, agentId, subagentId),
  );

  server.handle(subagentArtifactRpc, async ({ agentId, subagentId, path: artifactPath }, { paseo }) =>
    subagents.artifact(paseo, agentId, subagentId, artifactPath),
  );

  server.handle(getOrchestratorRpc, async ({ refresh }) => {
    await ready;
    return orchestrator.state(refresh ?? false);
  });

  server.handle(setOrchestratorRpc, async ({ planner, executor, accountId, inheritGlobal, applyTo }, { paseo }) => {
    await ready;
    const state = await orchestrator.save({ planner, executor, accountId, inheritGlobal });
    const applied = applyTo ? await orchestrator.apply(paseo, applyTo) : "none";
    return { state, applied };
  });

  // Must return synchronously: a returned promise closes the subscription when it settles.
  server.handle(watchAccountsSubscription, (_input, { push, signal }) => {
    const stop = service.onChange((revision) => {
      void push({ revision }).catch(() => undefined);
    });
    signal.addEventListener("abort", stop, { once: true });
    void ready.then(() => push({ revision: service.currentRevision() })).catch(() => undefined);
  });

  return () => {
    clearTimeout(warmup);
    clearInterval(quotaTimer);
    clearInterval(sweepTimer);
    for (const remove of removers) remove();
    void fallback.dispose();
    stats.dispose();
    service.dispose();
  };
}
