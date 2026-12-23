/// <reference types="vite/client" />

declare module 'plantuml-encoder' {
  const encoder: { encode(text: string): string };
  export default encoder;
}
