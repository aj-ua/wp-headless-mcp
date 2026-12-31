/** @mixmark-io/domino ships without types. Only what this project uses is declared. */
declare module '@mixmark-io/domino' {
  export function createDocument(html?: string, force?: boolean): Document;
}
