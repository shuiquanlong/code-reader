// Separate entry (`@tracer/core/engine`): tree-sitter (WASM) parsing for every supported language.
// Kept out of the main entry so the browser bundle never pulls it in unless it asks for it.
export { Engine, type WasmLoader } from "./engine";
export { createReadingDocument, type ReadingDocument, type ReadingFlow, type ReadingFunction } from "./readingDocument";
export type { SummaryPlan, SummaryTarget } from "./summaryPlan";
export { focusAt } from "./sourceMap";
export { parseProjectFile, type ProjectCall, type ProjectFile, type ProjectInclude, type ProjectSymbol } from "./projectFile";
export type { ClassFacts, ClassRef } from "./classFacts";
export { buildProjectIndex, buildProjectIndexAsync, buildIncludeResolver, type ProjectIndex, type ProjectResolution } from "./projectIndex";
export { extractFacts, functionLabel, nameOf, type FileFacts } from "./facts";
export { LANGUAGES, languageById, languageForPath, readingCapabilities, type LangId, type LanguageSpec, type TypeKind } from "./languages";
export { parseMacroAssumptions, projectMacros } from "./macroProjection";
export { cleanCallee } from "./callee";
export { buildFlow, type CallResolver, type CallTarget, type FlowOutcome, type FlowRequest } from "./flow";
export { buildFunctionIndex, callTrace, fileOverview, roleOf, type FunctionIndex, type IndexedFile } from "./overview";
export { Walkthrough } from "./walkthrough";
export type { ControlEdgeMeta, SemanticFlow, StepMeta } from "./control";
