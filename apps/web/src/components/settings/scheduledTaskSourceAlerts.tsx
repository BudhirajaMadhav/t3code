import type { AnyRouter } from "@tanstack/react-router";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { CircleAlertIcon } from "lucide-react";

import { getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { hasDesktopNotifications } from "~/threadNotifications";

import { toastManager } from "../ui/toast";

/** A source that fails this many polls in a row alerts once, until it recovers. */
const SOURCE_FAILURE_ALERT_THRESHOLD = 3;

/**
 * Fork: alerts when a scheduled task's polled source (Slack or a command) keeps failing, such as
 * a Slack 403 or a command that exits non-zero. App-lifetime.
 */
export function startScheduledTaskSourceAlerts(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const watched = new Map<EnvironmentId, () => void>();
  /** Tasks alerted for their current run of failures. */
  const alerted = new Set<string>();

  const alert = (
    environmentId: EnvironmentId,
    taskId: ScheduledTaskId,
    title: string,
    error: string,
  ) => {
    const heading = m(msg("Scheduled task source is failing"));
    const body = `${title}: ${error}`;
    const open = () =>
      void router.navigate({ to: "/settings/scheduled-tasks", search: { environmentId, taskId } });
    if (document.visibilityState === "visible" && document.hasFocus()) {
      const toastId = toastManager.add({
        type: "error",
        title: heading,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon: (
            <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
          ),
        },
        actionProps: {
          children: m(msg("Open scheduled tasks")),
          onClick: () => {
            toastManager.close(toastId);
            open();
          },
        },
      });
      return;
    }
    if (
      !hasDesktopNotifications(getClientSettings().notificationMode) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(heading, { body, silent: true });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        open();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const watch = (environmentId: EnvironmentId) =>
    registry.subscribe(
      serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
      (result) => {
        const data = AsyncResult.getOrElse(result, () => null);
        if (data === null) return;
        for (const task of data.tasks) {
          const health = task.sourceHealth;
          const key = `${environmentId}\u0000${task.id}`;
          if (health === undefined || health.consecutiveFailures < SOURCE_FAILURE_ALERT_THRESHOLD) {
            alerted.delete(key);
            continue;
          }
          if (alerted.has(key) || !task.enabled) continue;
          alerted.add(key);
          alert(environmentId, task.id, task.title, health.lastError ?? "");
        }
      },
      { immediate: true },
    );

  const sync = () => {
    const ids = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    for (const [id, stop] of watched) {
      if (ids.has(id)) continue;
      stop();
      watched.delete(id);
    }
    for (const id of ids) if (!watched.has(id)) watched.set(id, watch(id));
  };
  sync();
  const unsubscribe = registry.subscribe(environmentSummaries.environmentIdsAtom, sync);
  return () => {
    unsubscribe();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}
