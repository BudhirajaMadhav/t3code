import type { ScopedThreadRef, ThreadSlackThreadLink } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EyeIcon, EyeOffIcon, HashIcon, Link2OffIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowLines,
} from "../pullRequest/PullRequestListRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";

function LinkedSlackThreadRow({
  link,
  threadRef,
}: {
  link: ThreadSlackThreadLink;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const watch = useAtomCommand(threadEnvironment.watchSlackThread, { reportFailure: true });
  const unlink = useAtomCommand(threadEnvironment.unlinkSlackThread, { reportFailure: true });
  const key = { threadId: threadRef.threadId, channelId: link.channelId, threadTs: link.threadTs };
  const channel = link.channelName === null ? "Slack" : `#${link.channelName}`;
  const title = link.title ?? (link.threadTs === null ? gt`Slack conversation` : gt`Slack thread`);
  return (
    <div className="flex min-w-0 items-center gap-0.5">
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={gt`Open the Slack thread in ${{ channel }}: ${{ title }}`}
        className={cn(
          PULL_REQUEST_ROW_CLASS,
          "min-w-0 flex-1 px-2 hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        )}
      >
        <HashIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <PullRequestRowLines
          number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>{channel}</span>}
          title={title}
          updatedAt={link.linkedAt}
        />
      </a>
      {link.watch === undefined ? null : (
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              type="button"
              variant="ghost"
              size="sm"
              part="icon"
              className="group/watch"
              aria-label={gt`Stop watching the Slack thread`}
              onClick={() =>
                void watch({
                  environmentId: threadRef.environmentId,
                  input: { ...key, watching: false },
                })
              }
            />
          }
          label={gt`Watching: the agent wakes when someone replies. Click to stop.`}
        >
          <EyeIcon aria-hidden className="size-3.5 group-hover/watch:hidden" />
          <EyeOffIcon aria-hidden className="hidden size-3.5 group-hover/watch:block" />
        </SharedTooltipTrigger>
      )}
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            type="button"
            variant="ghost"
            size="sm"
            part="icon"
            aria-label={gt`Unlink the Slack thread`}
            onClick={() => void unlink({ environmentId: threadRef.environmentId, input: key })}
          />
        }
        label={gt`Unlink`}
      >
        <Link2OffIcon aria-hidden className="size-3.5" />
      </SharedTooltipTrigger>
    </div>
  );
}

export function ThreadDetailsThreadSlackRows({ threadRef }: { threadRef: ScopedThreadRef }) {
  const links = useQuietThreadShell(threadRef)?.slackThreads ?? [];
  return links.map((link) => (
    <LinkedSlackThreadRow
      key={`${link.channelId}/${link.threadTs}`}
      link={link}
      threadRef={threadRef}
    />
  ));
}
