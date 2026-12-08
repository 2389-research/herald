/**
 * The config functions `label.ts` needs, re-exported in one place. Kept separate so the label
 * module's import list names exactly what it consumes of the config layer, and a test can stub
 * the file layer without reaching into config.ts's internals.
 */
export { agentLabelFromEnv, nonEmpty } from "./config.ts";
export type { HeraldConfigFile } from "./config-file.ts";
