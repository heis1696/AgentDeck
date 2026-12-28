/** 协作协议标记（派单/咨询/调查/接力/评估/审核）的唯一清洗规则。新增标记只改这里。 */
const PROTOCOL_TAG_RE = /<\/?(?:delegate|consult|investigate|continue|round|review)\b[^>]*>/gi

/** 去掉协议标记本身，保留标记之间的正文：外来文本不能夹带可执行的协作指令 */
export function stripProtocolTags(text: string): string {
  return text.replace(PROTOCOL_TAG_RE, '')
}
