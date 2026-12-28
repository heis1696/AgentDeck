// 委派链的轮数与层级上限。

/** 全链共享轮数预算（二层委派：祖先已用轮数计入） */
export const MAX_TOTAL_ROUNDS = 8

/** 委派层级上限（领队 → 子领队 → 队员，共 3 层） */
export const MAX_DEPTH = 3
