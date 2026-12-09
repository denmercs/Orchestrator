import type { BoardView } from "../shared/control-room";
import type { ControlContext } from "./control-actions";
import { loadControlRoomState, saveAutoConfirm } from "./control-room-state";

// The auto-confirm switches live in the Control Room state file; these read them fresh on every action and board,
// so a switch flipped from the page counts at once.

export function withControlRoomSettings(ctx: ControlContext, file: string): ControlContext {
  return {
    ...ctx,
    autoConfirm: loadControlRoomState(file).autoConfirm,
    setAutoConfirm: async (kind, on) => saveAutoConfirm(file, kind, on),
  };
}

export function withBoardSettings(board: BoardView, file: string): BoardView {
  return { ...board, autoConfirm: loadControlRoomState(file).autoConfirm };
}
