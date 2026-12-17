/// <reference types="vite/client" />

declare module 'mammoth/mammoth.browser' {
  export interface MammothResult {
    value: string
    messages: Array<{ type: string; message: string }>
  }
  export function convertToHtml(input: { arrayBuffer: ArrayBuffer }): Promise<MammothResult>
  const mammoth: {
    convertToHtml: (input: { arrayBuffer: ArrayBuffer }) => Promise<MammothResult>
  }
  export default mammoth
}
