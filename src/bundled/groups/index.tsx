import type { PluginModule } from "../../plugins/api";
import { GroupsPage, isGroupsRoute } from "./GroupsPage";

export const inject = ["pages", "relay", "navigation"];

/** Opt-in Groups page: lists of people in the active community, kept out of
 * the channel list. Listed beside Agents and Workflows. */
export const apply: PluginModule["apply"] = (ctx) => {
  const { relay, navigation: navigator } = ctx;
  ctx.pages.register({
    id: "groups",
    title: "Groups",
    layout: "workspace",
    primary: true,
    route: { version: 1, validate: isGroupsRoute },
    component: ({ navigation }) => (
      <GroupsPage relay={relay} navigator={navigator} navigation={navigation} />
    ),
  });
};
