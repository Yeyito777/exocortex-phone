import { useApp } from "../../context";

/** Inputs of the activity rows for one chat (chip count and the Activity sheet). */
export function useActivityRows(convId: string) {
  const app = useApp();
  const summary = app.sidebar.conversations.value.get(convId);
  const store = app.transcripts.peek(convId);
  const goal = store?.state.value?.goal ?? summary?.goal ?? null;
  return { summary, goal, tools: app.daemon.tools.value, styles: app.daemon.externalStyles.value };
}
