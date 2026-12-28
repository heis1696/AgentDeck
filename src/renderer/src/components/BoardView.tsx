// 看板视图门面：只做逐名转出口，实现按职责分在 ./BoardView/ 下。
export { BOARD_EMPTY_ALL_HINT, BOARD_EMPTY_DAY_HINT } from './BoardView/boardDay'
export { boardDayFloor, boardDayKey, formatBoardDay, shiftBoardDay, onBoardDay, boardDayOptions, isOverAgeDay } from './BoardView/boardDay'
export { boardDiffStat, relativeBoardTime } from './BoardView/boardCardMeta'
export { boardCardKind, buildBoardTree, buildMeetingBoardTree } from './BoardView/boardTree'
export type { BoardNode } from './BoardView/boardTree'
export { BoardView } from './BoardView/boardView'
