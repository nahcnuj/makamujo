import type { FC } from "hono/jsx/dom";
import { Games } from "../../lib/Agent/games";
import { HighlightOnChange } from "../agt-compat";
import { useAgentContext } from "../contexts/AgentContext";
import { DeliveryVoltage } from "./DeliveryVoltage";
import { SupportPanel } from "./SupportPanel";

const _formatDuration = (d: Date) =>
  `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}:${d.getSeconds().toString().padStart(2, "0")}`;
// // Not implemented on an OBS browser...
// new Intl.DurationFormat('ja-JP', {
//   style: 'digital',
//   seconds: '2-digit',
//   minutes: '2-digit',
//   hours: '2-digit',
//   timeZone: 'Asia/Tokyo',
// }).format({
//   seconds: d.getSeconds(),
//   minutes: d.getMinutes(),
//   hours: d.getHours(),
// });

const formatNumber = new Intl.NumberFormat("ja-JP").format;

/**
 * Renders a count with its icon, or the icon alone when the count is missing
 * (not fetched) or zero, so the row keeps a constant height either way.
 */
export const formatCountWithIcon = (
  count: number | undefined,
  icon: string,
): string =>
  count !== undefined ? `${formatNumber(count)}${icon}` : `- ${icon}`;

/**
 * `Games[name].Component` is a union of per-game components, so handing it JSX
 * would demand props satisfying *every* member (an intersection of the games'
 * state shapes). The payload really is whichever game `playing.name` selects,
 * and that pairing is a runtime fact, so the component is narrowed to one that
 * accepts the union of state shapes. Each game's own `Component` remains what
 * validates the payload.
 */
type SelectedGameState = Parameters<
  (typeof Games)[keyof typeof Games]["Component"]
>[0]["state"];

/** Return type Hono's JSX accepts for a function component. */
type HonoReturn = ReturnType<FC<Record<string, never>>>;

type SelectedGameComponent = (props: {
  state: SelectedGameState;
}) => HonoReturn;

export function GamePanel() {
  const {
    playing,
    streamState,
    commentCount,
    previousStreamCommentCount,
    nGram,
    supportAnnouncements,
  } = useAgentContext();

  // console.log(playing);
  const Component: SelectedGameComponent = playing
    ? (Games[playing.name].Component as SelectedGameComponent)
    : () => null;

  return (
    <div className="h-full flex flex-col justify-between text-2xl/8">
      <div className="flex-none">
        {playing && <Component state={playing.state as SelectedGameState} />}
      </div>
      <div className="flex-none">
        <SupportPanel announcements={supportAnnouncements} />
        <DeliveryVoltage
          commentCount={commentCount ?? 0}
          previousStreamCommentCount={previousStreamCommentCount ?? 0}
          nGram={nGram}
        />
        <div className="flex items-baseline gap-2">
          <div className="flex flex-1 items-baseline justify-end gap-1 text-right">
            <span className="flex-none text-sm opacity-60">ギフト</span>
            <HighlightOnChange
              timeout={30_000}
              classNameOnChanged="text-yellow-300"
            >
              {formatCountWithIcon(streamState?.meta?.total?.gift, "🎁")}
            </HighlightOnChange>
          </div>
          <div className="flex flex-1 items-baseline justify-end gap-1 text-right">
            <span className="flex-none text-sm opacity-60">広告</span>
            <HighlightOnChange
              timeout={60_000}
              classNameOnChanged="text-yellow-300"
            >
              {formatCountWithIcon(streamState?.meta?.total?.ad, "📣")}
            </HighlightOnChange>
          </div>
        </div>
      </div>
    </div>
  );
}
