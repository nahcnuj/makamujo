/**
 * Agent core entry point.
 *
 * `MakaMujo` is the core of this project: it owns the agent session, speech
 * queue, comment/stream/gameplay decisions, and program-operation records.
 * Domain rules stay in `lib/domain/` as pure functions; infrastructure ports
 * (TTS, browser IPC, persistence, report delivery) are injected. Application
 * wiring (`index.ts` / composition) only constructs the agent and calls its
 * methods.
 */

export {
  type CookieClickerSaveStore,
  type GameStateReceiver,
  MakaMujo,
  type MakaMujoOptions,
  SILENCE_THRESHOLD_MS,
  type TalkModel,
  type TalkModelGenerateResult,
  type TTS,
  type VigilantFiestaHighscoreStore,
} from "./MakaMujo";
export {
  type PendingProgramApproval,
  PROGRAM_OPERATION_TICK_MS,
  type ProgramOperationSnapshot,
  type ProgramOperationsPolicy,
} from "./ProgramOperationManager";
