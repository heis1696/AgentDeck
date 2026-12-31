/** IPC 错误剥壳：electron invoke 的失败带「Error invoking remote method '…': Error: 」前缀，只留真话 */
export function cleanIpcError(text: string): string {
  return text.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || text
}
export const describeIpcError = (cause: unknown): string => cleanIpcError(cause instanceof Error ? cause.message : String(cause))
