import type { PluginClientContext } from "@getpaseo/plugin/client";
import { contributeControlRoom } from "./client/control-room-badge";
import { CURSOR_THEMES } from "./client/cursor-themes";
import { OrchestrationDashboard } from "./client/orchestration-dashboard/dashboard";
import { PromotePanel } from "./client/promote-panel";
import { contributePromoteEntry } from "./client/promote-entry";
import { contributeSessionRolePills } from "./client/session-role-pills";
import { SLACK_PANEL, SlackPanel } from "./client/slack-panel";
import { attachSkill } from "./shared/pipeline";
import { INSTALL_LABEL } from "./shared/install";
import { startMemoryReplay } from "./shared/replay-rpc";
const TITLE = INSTALL_LABEL ? `Orchestration (${INSTALL_LABEL})` : "Orchestration";

export default function contribute(client: PluginClientContext) {
  client.addSurface("orchestration", OrchestrationDashboard);
  client.addSidebarItem({
    id: "orchestration",
    title: TITLE,
    icon: "Activity",
    surface: "orchestration",
  });

  client.addCommandCenterItem({
    id: "open-orchestration",
    title: INSTALL_LABEL ? `Open orchestration dashboard (${INSTALL_LABEL})` : "Open orchestration dashboard",
    icon: "Activity",
    keywords: ["orchestration", "status", "dashboard", "schedules", "agents", "standup"],
    context: "global",
    onSelect({ openSurface }) {
      openSurface("orchestration");
    },
  });

  // Replays this repo's past Reviews in three memory arms. Progress lands in `.harness/replay/run/` (run.log shows the cost cap).
  client.addCommandCenterItem({
    id: "replay-past-reviews",
    title: "Replay past Reviews (memory)",
    icon: "History",
    keywords: ["replay", "review", "memory", "arms", "experiment"],
    context: "workspace",
    async onSelect({ rpc, workspace }) {
      await rpc(startMemoryReplay, { root: workspace.projectRootPath });
    },
  });

  // Slack panel: the messages that need a reply, with a reply box, in the Explorer (right-hand) pane.
  const offSlackPanel = client.addWorkspacePanel({
    id: SLACK_PANEL,
    title: "Slack",
    icon: "Hash",
    context: "workspace",
    locations: ["explorer"],
    Component: SlackPanel,
  });
  const offSlackCommand = client.addCommandCenterItem({
    id: "open-slack-panel",
    title: "Open Slack panel",
    icon: "Hash",
    keywords: ["slack", "panel", "reply", "messages"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel(SLACK_PANEL, { location: "explorer" });
    },
  });

  // Composer "Skills": attach a skill from a connected source to a running agent.
  const offAttach = client.addAttachmentSource({
    id: "skills",
    title: "Skills",
    icon: "FileText",
    pickerTitle: "Attach a skill",
    searchPlaceholder: "Search skills",
    search: attachSkill,
  });
  const offPills = contributeSessionRolePills(client);
  const offControlRoom = contributeControlRoom(client);
  const offThemes = CURSOR_THEMES.map((theme) => client.addTheme(theme));
  // Promote: a slash command and a composer pill that open the same form, which starts a Story on a
  // scratch ticket. The screen takes the title (from /promote args) and the workspace via its params.
  const offPromoteScreen = client.addScreen({ id: "promote", title: "Promote to story", Component: PromotePanel });
  const offPromote = contributePromoteEntry(client);
  return async () => {
    await Promise.all([
      offAttach(),
      offPills(),
      offControlRoom(),
      offPromote(),
      offPromoteScreen(),
      offSlackPanel(),
      offSlackCommand(),
      ...offThemes.map((off) => off()),
    ]);
  };
}
