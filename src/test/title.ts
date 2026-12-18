import assert from "node:assert/strict";
import { readAgent } from "./panel-css";
import { readFileSync } from "node:fs";
import { cleanGeneratedTitle, fallbackTitle, generateChatTitle, titleMessages, TITLE_MAX_CHARS } from "../runtime/title";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

console.log("\nchat titles");

await check("fallback strips attachment ids and keeps the file name", () => {
  const title = fallbackTitle("Read @artifact:f223bed9-25b0-4e62-b124-44d92c41b5f3 (TRAVEL-DOSIER-TEST.txt) and summarise it");
  assert.doesNotMatch(title, /@artifact:/);
  assert.doesNotMatch(title, /f223bed9/);
  assert.match(title, /TRAVEL-DOSIER-TEST\.txt/);
  assert.ok(title.length <= TITLE_MAX_CHARS + 1);
});

await check("fallback removes politeness filler and capitalises", () => {
  assert.equal(fallbackTitle("please can you find phone offers on jumia"), "Find phone offers on jumia");
  assert.equal(fallbackTitle("Could you check the weather in Lagos?"), "Check the weather in Lagos?");
  assert.equal(fallbackTitle("https://www.jumia.com.ng/catalog/phones"), "Jumia.com.ng");
});

await check("fallback handles attachment-only prompts and empty text", () => {
  assert.equal(fallbackTitle("@artifact:12345678 (MBA8206 Olajide Timilehin.pdf)"), "Review MBA8206 Olajide Timilehin.pdf");
  assert.equal(fallbackTitle("@artifact:12345678 (a.pdf) @artifact:87654321 (b.pdf)"), "Review 2 files");
  assert.equal(fallbackTitle("   "), "New chat");
});

await check("fallback clamps long prompts on a word boundary", () => {
  const title = fallbackTitle("Navigate to Jumia and search for phone offers with the best discount codes available today in Nigeria");
  assert.ok(title.length <= TITLE_MAX_CHARS + 1, `too long: ${title.length}`);
  assert.ok(title.endsWith("…"), "long titles end with an ellipsis");
  assert.doesNotMatch(title, /\s…$/, "no dangling space before the ellipsis");
});

await check("cleanGeneratedTitle removes labels, quotes, markdown and trailing punctuation", () => {
  assert.equal(cleanGeneratedTitle('Title: "Jumia Phone Offers."', "fallback"), "Jumia Phone Offers");
  assert.equal(cleanGeneratedTitle("**Compare Laptop Prices**", "fallback"), "Compare Laptop Prices");
  assert.equal(cleanGeneratedTitle("# Flight search\nsecond line", "fallback"), "Flight search");
  assert.equal(cleanGeneratedTitle("`Weather in Lagos`", "fallback"), "Weather in Lagos");
  assert.equal(cleanGeneratedTitle("chat about travel documents", "fallback"), "Chat about travel documents");
});

await check("cleanGeneratedTitle rejects unusable replies and falls back", () => {
  assert.equal(cleanGeneratedTitle("", "Fallback title"), "Fallback title");
  assert.equal(cleanGeneratedTitle("I'm sorry, I can't help with that.", "Fallback title"), "Fallback title");
  assert.equal(cleanGeneratedTitle("Untitled", "Fallback title"), "Fallback title");
  assert.equal(cleanGeneratedTitle("x".repeat(130), "Fallback title"), "Fallback title");
  const long = cleanGeneratedTitle("One two three four five six seven eight nine ten eleven twelve", "Fallback title");
  assert.equal(long.split(" ").length <= 10, true, "clamped to ten words");
});

await check("titleMessages sends the prompt and reply, capped", () => {
  const messages = titleMessages(
    "Find a public PDF about Nigerian tax law and read it @artifact:abc123 (tax.pdf)",
    "I found the Federal Inland Revenue Service guide."
  );
  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.role, "system");
  assert.match(String(messages[0]?.content), /2 to 5 words/);
  const user = String(messages[1]?.content);
  assert.match(user, /Find a public PDF/);
  assert.match(user, /Federal Inland Revenue Service/);
  assert.doesNotMatch(user, /@artifact:/);
});

await check("generateChatTitle returns the cleaned model title", async () => {
  let seen = 0;
  const title = await generateChatTitle({
    text: "find and download a public document online and read it",
    reply: "Here is the document I downloaded.",
    complete: async () => {
      seen += 1;
      return '  "Public Document Download"  ';
    }
  });
  assert.equal(seen, 1);
  assert.equal(title, "Public Document Download");
});

await check("generateChatTitle falls back when the provider fails or answers junk", async () => {
  const failed = await generateChatTitle({
    text: "Navigate to Jumia and search for phone offers",
    complete: async () => {
      throw new Error("network down");
    }
  });
  assert.equal(failed, "Navigate to Jumia and search for phone offers");

  const junk = await generateChatTitle({
    text: "Compare three laptops under 500k",
    complete: async () => "Title:"
  });
  assert.equal(junk, "Compare three laptops under 500k");
});

await check("host, agent and store wire auto-titling with a rename lock", () => {
  const host = readFileSync("src/runtime/host/host.ts", "utf8");
  const titles = readFileSync("src/runtime/host/titles.ts", "utf8");
  assert.match(host, /maybeTitleChat\(chatId, input\.text, settings\)/, "finished first runs trigger a title pass");
  assert.match(titles, /chat\.titleLocked/, "renamed chats are never overwritten");
  assert.match(titles, /routing\?\.extraction \|\| settings\.model/, "title calls use the extraction model");
  assert.match(titles, /filter\(\(message\) => message\.role === "user"\)\.length !== 1/, "only the first exchange is titled");
  const agent = readAgent();
  assert.match(agent, /!chat\.titleLocked && chat\.messageCount <= 1/);
  assert.match(agent, /fallbackTitle\(text\)/);
  const store = readFileSync("src/panel/store/actions.ts", "utf8");
  assert.match(store, /chat\.titleLocked = true/, "manual rename locks the title");
});

console.log(`\n${passed} title checks passed${process.exitCode ? " (with failures)" : ""}\n`);
