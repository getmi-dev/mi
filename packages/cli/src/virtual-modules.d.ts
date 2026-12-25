// Modules that exist only in the build (scripts/build.ts), for the parts of the CLI that run only in the
// built `mi`.

/** The archives embedded in `mi` (EmbeddedArchive in embedded.ts). */
declare module "mi:embedded" {
  /** The TUI's syntax grammars, extracted to `<cache>/grammars/<hash>`. */
  export const grammars: { readonly file: string; readonly hash: string }
}
