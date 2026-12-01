/**
 * 中文标点与空值常量。
 *
 * 移植自 LISA src/utils/symbols.ts：去掉 getLocale 多语言分支，只保留中文口径，
 * 调用方仍通过 getSymbols() 取用，便于后续接入多语言时替换实现。
 */
export const EMPTY_TEXT = '--';

export const SYMBOLS = {
  COMMA: '，',
  COLON: '：',
  SENTENCE_SPACE: '',
  FULL_STOP: '。',
} as const;

export type SymbolsType = typeof SYMBOLS;

export function getSymbols(): SymbolsType {
  return SYMBOLS;
}
