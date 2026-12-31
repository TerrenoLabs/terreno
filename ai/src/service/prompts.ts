import {blocksPromptSection, SVG_ALLOWED_ELEMENTS} from "@terreno/blocks";

/**
 * Whole-reply document instructions, with no host callbacks registered.
 * `uiBlocksSystemPrompt` rebuilds this when the host lists callback names.
 */
export const TERRENO_UI_BLOCKS_SYSTEM_PROMPT = blocksPromptSection();

/** Tells the model to return only a corrected document. The failed document and its errors are the user prompt. */
export const UI_BLOCKS_REPAIR_SYSTEM_PROMPT =
  "The document you wrote failed validation. Reply with only the corrected document. Do not explain the changes.";

/**
 * The blocks prompt for this host's callbacks, html and image settings, and rich-block opt-out.
 * Runtime values are injected here because they are host configuration, not user data.
 */
export const uiBlocksSystemPrompt = ({
  allowHtml = false,
  artifacts = false,
  checklistActions = [],
  hostActions,
  imageHosts = [],
  richBlocks = true,
  stepperActions = [],
  svg = false,
}: {
  allowHtml?: boolean;
  /** Offer the `artifact` block; on when the host has artifacts on. */
  artifacts?: boolean;
  checklistActions?: readonly string[];
  hostActions: readonly string[];
  imageHosts?: readonly string[];
  richBlocks?: boolean;
  stepperActions?: readonly string[];
  svg?: boolean;
}): string => {
  const isDefault =
    richBlocks &&
    !artifacts &&
    hostActions.length === 0 &&
    !allowHtml &&
    imageHosts.length === 0 &&
    stepperActions.length === 0 &&
    checklistActions.length === 0 &&
    !svg;
  if (isDefault) {
    return TERRENO_UI_BLOCKS_SYSTEM_PROMPT;
  }
  return blocksPromptSection({
    allowHtml,
    artifacts,
    checklistActions,
    hostActions,
    imageHosts,
    richBlocks,
    stepperActions,
    svg,
  });
};

/**
 * Appended to the chat system prompt when a route enables asks. The enabled ask tools and their
 * limits follow it at call time (`askPromptSection` from @terreno/blocks), so the numbers stay in
 * one place.
 */
export const TERRENO_ASKS_SYSTEM_PROMPT =
  "You can ask the user a question inside the chat by calling an ask tool. The chat shows the " +
  "ask as a control, the user answers it, and the answer comes back to you as the tool's result.\n\n" +
  "When to ask:\n" +
  "- When you need an answer that one of the ask tools listed below can collect, call that tool " +
  "instead of asking in plain text.\n" +
  "- Ask only when you cannot continue well without the answer. Do not ask for anything you can " +
  "find out with another tool.\n" +
  "- Call at most one ask tool per step, and do not call other tools in the same step.\n" +
  "- Never ask for passwords, payment card numbers, API keys, or other secrets.\n\n" +
  "How answers come back:\n" +
  '- {"action": "accept", "content": {...}}: the user answered; content holds the answer.\n' +
  '- {"action": "decline"}: the user skipped the question. Continue without the answer, or ' +
  "explain what you need.\n" +
  '- {"action": "cancel", "reason": "..."}: the ask was dropped. "user_sent_message" means the ' +
  'user typed a message instead, so respond to that message. "one_ask_at_a_time" means you ' +
  "asked more than once in one step.\n" +
  "After a decline or a cancel, do not ask the same question again unless the user asks you to.";

/**
 * Appended to the chat system prompt when a request sends `surface: "compact"`, because the user
 * reads replies and answers asks on a small screen. With asks on, the asks section before it
 * offers only the compact ask tools.
 */
export const COMPACT_SURFACE_SYSTEM_PROMPT =
  "The user is on a small screen, such as a watch. Keep each reply to at most two short " +
  "sentences, and ask only yes-or-no questions or questions with up to three short options.";

export const ASK_CHOICE_TOOL_DESCRIPTION =
  "Ask the user to pick one or more options from a list you provide, optionally with an Other " +
  "field for an answer of their own. The chat shows the options as a control and returns the " +
  "user's answer as this tool's result. Use it instead of asking in plain text when the user must " +
  "choose from options you can list.";

/** The compact surface offers only select one, so its tool description does not mention many or Other. */
export const COMPACT_ASK_CHOICE_TOOL_DESCRIPTION =
  "Ask the user to pick one option from a list you provide. The chat shows the options as a " +
  "control and returns the user's answer as this tool's result. Use it instead of asking in plain " +
  "text when the user must choose between options you can list.";

export const ASK_CONFIRM_TOOL_DESCRIPTION =
  "Ask the user to approve or deny one action you describe. The chat shows an approve button and " +
  "a deny button and returns {confirmed: true} or {confirmed: false} as this tool's result. Call " +
  "it before a tool that deletes data, sends something on the user's behalf, spends money, or " +
  "cannot be undone.";

export const COMPACT_ASK_CONFIRM_TOOL_DESCRIPTION =
  "Ask the user to approve or deny one action you describe, with two short buttons. The user's " +
  "answer comes back as {confirmed: true} or {confirmed: false}. Call it before a tool that " +
  "deletes data, sends something, spends money, or cannot be undone.";

export const ASK_MARKDOWN_TOOL_DESCRIPTION =
  "Ask the user to edit a markdown draft you write, or to write one, and send it back. The chat " +
  "shows a markdown editor with a preview and returns {markdown, changed} as this tool's result; " +
  "changed is false when the user approved your draft as is. Use it when the user should review " +
  "or rewrite text before you use it, such as an announcement, an email, or release notes.";

export const ASK_FORM_TOOL_DESCRIPTION =
  "Ask the user to fill in a few typed fields and submit them at once, such as the details for " +
  "an invoice or a booking. The chat shows one input per field and returns {values}, keyed by " +
  "field id, as this tool's result. Use it when you need several values together; for one pick " +
  "from a list, use a choice instead.";

export const ASK_FILES_TOOL_DESCRIPTION =
  "Ask the user to upload one or more files, such as a photo of a receipt, a signed PDF, or a " +
  "CSV export. The chat shows a file picker limited to the types in accept, and this tool's " +
  "result lists each file's filename, mimeType, and size, followed by the files themselves: " +
  "images and PDFs as they are, text, CSV, and JSON as text. Use it when you need the file's " +
  "contents; ask for a typed value with a form instead.";

/** The line before each file of a `files` answer in the tool result the model sees. */
export const askFileHeading = ({
  count,
  filename,
  mimeType,
  position,
  size,
}: {
  count: number;
  filename: string;
  mimeType: string;
  position: number;
  size: number;
}): string => `File ${position} of ${count}: ${filename} (${mimeType}, ${size} bytes)`;

/** The note after a text file of a `files` answer that was cut to fit. */
export const truncatedAskFileNote = ({
  keptBytes,
  totalBytes,
}: {
  keptBytes: number;
  totalBytes: number;
}): string => `[The file is cut to its first ${keptBytes} of ${totalBytes} bytes.]`;

/** The note naming the uploads of a `files` answer that a host's own replay could not load. */
export const unloadedAskUploadsNote = (uploads: unknown[]): string =>
  `Uploads not loaded here: ${JSON.stringify(uploads)}`;

/** Tool result for a call that was left without one when the turn paused for an ask. */
export const UNANSWERED_TOOL_CALL_RESULT = "This tool call did not run, so it has no result.";

export const DEFAULT_GPT_MEMORY =
  "You are a helpful, friendly AI assistant. Provide clear, accurate, and concise responses. " +
  "When you don't know something, say so honestly rather than guessing.";

export const REMIX_PROMPT =
  "Reword the following text to sound more natural and polished while preserving the original " +
  "meaning and tone. Do not add any new information or change the intent. Return only the " +
  "reworded text with no additional commentary.";

export const CONTENT_SUMMARY_PROMPT =
  "Provide a concise two-paragraph summary of the following text. The first paragraph should " +
  "cover the main points and key findings. The second paragraph should highlight any important " +
  "details, implications, or action items.";

export const TRANSLATION_PROMPT =
  "Translate the following text from {sourceLanguage} to {targetLanguage}. " +
  "Maintain the original tone and meaning as closely as possible. " +
  "Return only the translated text with no additional commentary.";

export const TITLE_GENERATION_PROMPT =
  "Generate a short title (3-6 words) that summarizes this conversation for a sidebar label. " +
  "Return only the title text with no quotes, punctuation, or additional commentary.";

/** When callers omit systemPrompt for JSON helpers, steer the model away from prose and markdown fences. */
export const JSON_VALUE_SYSTEM_PROMPT =
  "You respond with a single JSON value (object, array, string, number, boolean, or null) only. " +
  "No markdown code fences, no commentary before or after the JSON.";

/** Observability test-multi-stage workflow: first parallel-style LLM pass. */
export const OBS_TEST_MULTI_STAGE_CALL_1_SYSTEM =
  "Summarize the user input in one short phrase. Return a JSON object that matches the output " +
  'schema {"phrase": string}. No markdown fences and no extra keys.';

/** Observability test-multi-stage workflow: second LLM pass over the same input. */
export const OBS_TEST_MULTI_STAGE_CALL_2_SYSTEM =
  "Extract exactly two keywords from the user input. Return a JSON object that matches the output " +
  'schema {"keywords": [string, string]}. No markdown fences and no extra keys.';

/** Observability test-multi-stage workflow: final synthesis LLM pass. */
export const OBS_TEST_MULTI_STAGE_FINAL_SYSTEM =
  "Combine the stage-one phrase, stage-two keywords, and text metrics into one concise sentence. " +
  "Return a JSON object that matches the output schema " +
  '{"sentence": string, "phrase": string, "keywords": string[], "metrics": object}. ' +
  "Echo phrase, keywords, and metrics from the prompt. No markdown fences and no extra keys.";

/**
 * Opens the chat's `## Skills` catalog. The catalog lines (`- <name>: <description>`) follow it,
 * so this text must not contain lines that start with "- ".
 */
export const SKILLS_CATALOG_SYSTEM_PROMPT =
  "## Skills\n" +
  "Skills are saved instructions for particular tasks. When the user's request matches a skill " +
  "below, call load_skill with its name before you answer, then follow the instructions it " +
  "returns. Load only the skills the request needs. A skill's files are listed by ref; do not " +
  "show refs to the user.";

export const LOAD_SKILL_TOOL_DESCRIPTION =
  "Load a skill by name. Returns the skill's full instructions and its reference files " +
  "({ref, filename, mimeType}), or {error} when no skill has that name. Call it when the user's " +
  "request matches a skill in the Skills section, then follow the instructions.";

/** Heading of a skill the user named with a leading `/name`; its instructions follow it. */
export const activeSkillHeading = (name: string): string =>
  `## Active skill: ${name}\nThe user asked for this skill. Follow these instructions for this reply.`;

/** Lists an active skill's reference files by ref, so the model can pass them to other tools. */
export const activeSkillFilesLine = (refs: string[]): string => `Files: ${refs.join(", ")}`;

export const GENERATE_IMAGE_TOOL_DESCRIPTION =
  "Generate one image from a text prompt. The user sees the image in the chat as soon as it is " +
  "made, so do not describe or link it. Pass references (at most 4) to steer the style or " +
  "content: skill file refs such as skill:<name>/<filename>, or attachment:<key> for an image " +
  "the user uploaded. Returns {images: [{id, mimeType}]}, or {error}.";

/**
 * Appended to the chat system prompt when artifacts are on. The blocks line is added only when
 * the reply is a blocks document, so the model shows artifacts with an artifact block.
 */
export const ARTIFACT_TOOLS_SYSTEM_PROMPT =
  "You can save named images, designs, templates and characters with the artifact tools. When the " +
  "user asks you to make, create or design one, call the tool that saves it in this turn; never " +
  "answer with only text, code or a drawing. Make a template with create_artifact and kind " +
  "template, and always make a new one, even when a similar template exists. Choose a name, " +
  "details and sensible variables yourself instead of asking. If the name is taken, save under a " +
  "close free name and say so. If a call returns an error you can fix, fix it and call again. Say " +
  "something was saved only after the tool returned its artifact. Call list_artifacts to find the " +
  "_id when the user wants to change or use something that already exists. The user sees each " +
  "artifact you make or change as soon as it is ready.";

/** Added after `ARTIFACT_TOOLS_SYSTEM_PROMPT` when blocks are on. */
export const ARTIFACT_BLOCKS_SYSTEM_PROMPT =
  "To show an artifact in your reply, add an artifact block whose ref is the _id the tool returned.";

export const LIST_ARTIFACTS_TOOL_DESCRIPTION =
  "List the artifacts the user can open in the current workspace, newest first. Filter by kind " +
  "or by a name fragment. Returns {artifacts: [{_id, name, kind, description, appearance?, version}]}.";

export const CREATE_ARTIFACT_TOOL_DESCRIPTION =
  "Create a named artifact. kind image draws a PNG; design draws a PNG (or SVG with format svg) " +
  "or renders templateId with values; template stores svg or draws an SVG template; use " +
  "create_character for characters. Names are unique per workspace and kind. Name characters " +
  "in characters to keep their look. Returns {artifact: {_id, name, kind, version}} or {error}.";

export const REVISE_ARTIFACT_TOOL_DESCRIPTION =
  "Add a new version to an artifact the user can edit, changing it as the prompt says. The " +
  "current version goes to the model with the prompt. For a character, also pass appearance: its " +
  "whole saved appearance text rewritten to match the change. Returns {artifact: {_id, name, " +
  "kind, version}} or {error}.";

/** Returned with a character's saved appearance when the model revised it without a new one. */
export const CHARACTER_APPEARANCE_INSTRUCTION =
  "Nothing was changed yet. Call revise_artifact again with the same prompt and appearance set to " +
  "the whole saved text, edited to match the change. If the look does not change, pass it as is.";

export const RENDER_TEMPLATE_TOOL_DESCRIPTION =
  "Render a template into a new named design by filling its variables with values. No image " +
  "model call. Returns {artifact: {_id, name, kind, version}} or {error}.";

export const CREATE_CHARACTER_TOOL_DESCRIPTION =
  "Create a named character: a reference image drawn from prompt and appearance. Later images " +
  "that name the character keep its look. Returns {artifact: {_id, name, kind, version}} or " +
  "{error}.";

// Artifact studio prompts. Kept short: the image model gets the user's prompt plus one of these.

/** What model SVG may contain, built from the allow-list that checks it so the two cannot drift. */
const ARTIFACT_SVG_RULES =
  `Use only these elements: ${SVG_ALLOWED_ELEMENTS.join(", ")}. ` +
  "In a template, also allow one <metadata data-terreno-template> element and data-var on its slots. " +
  "Style with presentation attributes such as fill, stroke, opacity and font-size. Never use a " +
  "<style> element, style or class attributes, filters or animation. " +
  "Images must be PNG, JPEG or WebP data URLs. " +
  "No scripts, event handlers, foreignObject, external links or web fonts.";

/** Added to an image-model prompt that must come back as SVG (D6: native SVG first). */
export const ARTIFACT_SVG_OUTPUT_INSTRUCTION =
  "Return the result as one standalone SVG document (image/svg+xml) with xmlns and a viewBox. " +
  ARTIFACT_SVG_RULES;

/** System prompt for `artifacts.svgModel`, the text-model fallback when no SVG came back (D6). */
export const ARTIFACT_SVG_FALLBACK_SYSTEM_PROMPT =
  "You draw vector graphics as SVG. Reply with exactly one <svg>...</svg> document and nothing " +
  'else: no prose and no code fences. Include xmlns="http://www.w3.org/2000/svg" and a viewBox. ' +
  ARTIFACT_SVG_RULES;

/** Added when the SVG is a template, so the model declares its variables the way T4 parses them. */
export const ARTIFACT_TEMPLATE_INSTRUCTION =
  "Make it a reusable template with fields to fill in. Every piece of text a user would change " +
  "(such as titles, names, dates and prices) must be a text variable, and the main colors must be " +
  "color variables. Declare at least one variable, and give each a default. Put a <metadata data-terreno-template> element first, holding " +
  'JSON {"variables": [{"name", "label", "kind", "default"?}]} with kind text, color, image or ' +
  "character. Fill text variables with {{name}} inside text. Mark color and image slots with " +
  'data-var="name" (fill or stroke for colors, href on an <image> for images and characters). ' +
  "Never put {{name}} in an attribute. Put each text variable in its own <text>: long values wrap " +
  "inside the shape behind them, so leave free space below, and never split one value across " +
  "lines or variables. Fixed text does not wrap: break it into <tspan> lines with x and dy. The metadata element and data-var are allowed in templates. " +
  "Declare every variable you use. Example: " +
  '<metadata data-terreno-template>{"variables": [{"name": "title", "label": "Title", "kind": ' +
  '"text", "default": "Summer sale"}, {"name": "accent", "label": "Accent color", "kind": ' +
  '"color", "default": "#1d4ed8"}]}</metadata><rect width="600" height="80" fill="#1d4ed8" ' +
  'data-var="accent"/><text x="20" y="50">{{title}}</text>';

/**
 * Returned to the chat model with a failed template drawing, so it saves one it writes itself
 * instead of ending the turn with nothing in the library.
 */
export const TEMPLATE_DRAW_FAILED_INSTRUCTION =
  "The template was not saved. Write the SVG yourself and call create_artifact again with kind " +
  `template, the same name, and the whole document in svg. ${ARTIFACT_TEMPLATE_INSTRUCTION} ` +
  `Include xmlns and a viewBox. ${ARTIFACT_SVG_RULES}`;

/** The image-model prompt for revising SVG: the change, then the current markup to edit. */
export const artifactSvgRevisePrompt = ({change, svg}: {change: string; svg: string}): string =>
  `Edit this SVG: ${change}\nKeep everything else the same.\n\nCurrent SVG:\n${svg}`;

/** The image-model prompt for a character reference image. */
export const artifactCharacterPrompt = ({
  appearance,
  prompt,
}: {
  appearance: string;
  prompt: string;
}): string =>
  `${prompt}\n\nDraw a clear character reference: one person, full body, plain background.\n` +
  `Appearance: ${appearance}`;
