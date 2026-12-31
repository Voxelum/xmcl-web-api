import { chat } from "./chatgpt.ts";
import {
  placeholderAllUrlInMarkdown,
  restoreAllUrlInMarkdown,
  splitMarkdownIfLengthLargerThanWindow,
} from "./markdown.ts";
import { splitHTMLChildrenLargerThanWindowByTag } from "./html.ts";

const markdownPrompt =
  "You are an asistant of a Minecraft mod developer. You are asked to translate the mod description into different languages by locale code. I'm going to give you markdown text. You should give me translated markdown text. Do not wrap extra markdown code block (```) to the output, and do not add locale prefix to output.";
const htmlPrompt =
  "You are an asistant of a Minecraft mod developer. You are asked to translate the mod description into different languages by locale code. I'm going to give you html text. You should give me translated html text. Do not add locale prefix to output.";
const plainPrompt =
  "You are an asistant of a Minecraft mod developer. You are asked to translate the mod description into different languages by locale code. Please do not add locale prefix to output.";

/**
 * Translate text into the target locale via Agnes (the default OpenAI-style
 * endpoint). Takes the API key explicitly instead of reading `Deno.env` so it
 * runs on every platform.
 */
export async function translate(
  locale: string,
  text: string,
  textType: "text/markdown" | "text/html",
  key: string | undefined,
  checkResponse?: (response: Response) => void,
) {
  const process = async (t: string, prom: string) => {
    if (checkResponse && !t.trim()) return t;
    const resp = await chat({
      key,
      messages: [
        { role: "system", content: prom },
        {
          role: "user",
          content: "Translate following text into zh-CN:\nHello World",
        },
        { role: "assistant", content: "你好世界" },
        {
          role: "user",
          content: `Translate following text into ${locale}:\n${t}`,
        },
      ],
    }, checkResponse);
    if (checkResponse) {
      if (!resp || typeof resp !== "object") {
        throw new Error("Unexpected chat response: invalid body");
      }
      if ("error" in resp) {
        const message = resp.error?.message;
        throw new Error(
          typeof message === "string" &&
            /\brate limit(?:ed|ing)?\b/i.test(message)
            ? "Rate limited"
            : "translation provider failed",
        );
      }
      if (
        !Array.isArray(resp.choices) ||
        typeof resp.choices[0]?.message?.content !== "string"
      ) {
        throw new Error("Unexpected chat response: invalid choices");
      }
    }
    if ("error" in resp) {
      return resp;
    }
    if (
      !resp.choices || resp.choices.length === 0 || !resp.choices[0].message
    ) {
      return {
        error: {
          code: "invalid_response",
          message: `Unexpected chat response: ${JSON.stringify(resp)}`,
          type: "invalid_response",
        },
      };
    }
    let content = resp.choices[0].message.content;
    if (content.startsWith("```" + locale)) {
      content = content.substring(("```" + locale).length);
      content = content.substring(0, content.length - 3);
    }
    if (content.startsWith(locale)) {
      content = content.substring(locale.length);
    }
    if (checkResponse && !content.trim()) {
      throw new Error("translation provider returned no content");
    }
    return content;
  };

  let result = "";
  if (textType === "text/markdown") {
    const holder: string[] = [];
    const transformed = placeholderAllUrlInMarkdown(text, holder);
    const chunks = splitMarkdownIfLengthLargerThanWindow(transformed);
    const outputs = await Promise.all(
      chunks.map((ch) => process(ch, markdownPrompt)),
    );
    const err = outputs.find((o) => typeof o === "object");
    if (err) return err;
    result = restoreAllUrlInMarkdown(outputs.join(""), holder);
  } else if (textType === "text/html") {
    const chunks = splitHTMLChildrenLargerThanWindowByTag(text);
    const outputs = await Promise.all(
      chunks.map((ch) => process(ch, htmlPrompt)),
    );
    const err = outputs.find((o) => typeof o === "object");
    if (err) return err;
    result = outputs.join("");
  } else {
    const translated = await process(text, plainPrompt);
    if (typeof translated === "object") return translated;
    result = translated;
  }

  return result;
}
